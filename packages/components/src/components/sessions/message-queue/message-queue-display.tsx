import { cn } from '@lody/views/lib/cn';
import * as stylex from '@stylexjs/stylex';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  type DragEndEvent,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import {
  SortableContext,
  sortableKeyboardCoordinates,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { useTranslation } from 'react-i18next';
import type { MessageQueueItem, SessionId } from '@lody/shared';
import { ChevronDown } from 'lucide-react';
import { Collapsible } from '@lody/ui/collapsible';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, duration, ease, space, text } from '@lody/ui/tokens/scales.stylex';
import { Tooltip } from '@lody/ui/tooltip';
import { observeResizeOnAnimationFrame } from '@/lib/resize-observer';
import {
  NO_SCROLL_EDGE_OVERFLOW,
  buildScrollEdgeFadeMask,
  readScrollEdgeOverflow,
  scrollEdgeOverflowEquals,
} from '@/lib/scroll-edge-fade';
import { MessageQueueRow } from './message-queue-row';
import { ScheduledQueueRow, type ScheduledQueueItem } from './scheduled-queue-row';
import { PendingQueueRow } from './pending-queue-row';
import type { QueuedRunConfigSummary } from './queued-message-details';
import type { PendingSessionSend } from '@/lib/session-pending-sends';
import { deriveSessionSendProgress, isSavedQueueEdit } from '@/lib/session-send-status';
import { isNativeAppShell } from '@/lib/native-platform';
import { queueSurface, useQueueDockMode } from './surface';
import {
  usePendingQueueActions,
  usePendingQueueEdits,
  usePendingQueueRecords,
} from './use-pending-queue-records';

export type MessageQueueDisplayProps = {
  sessionId: SessionId;
  items: MessageQueueItem[];
  onRemove: (cid: string) => void | Promise<void>;
  onReorder: (activeCid: string, overCid: string) => void | Promise<void>;
  /** Start a composer edit of this row. */
  onEditStart: (item: MessageQueueItem) => void | Promise<void>;
  /** The row this device is editing in the composer, if any. */
  editingCid?: string | null;
  /** The held row's "Editing" label returns focus to the composer. */
  onFocusEdit?: (item: MessageQueueItem) => void;
  /** A held edit was discarded before it saved; release the row. */
  onPendingEditDiscarded?: (item: MessageQueueItem) => void | Promise<void>;
  /** Return a failed held queued-message edit back to the composer. */
  onEditPendingEdit?: (
    item: MessageQueueItem,
    pendingEdit: PendingSessionSend
  ) => void | Promise<void>;
  /** Return a failed queue-bound pending send back to the composer. */
  onEditPendingSend?: (record: PendingSessionSend) => void | Promise<boolean | void>;
  onSteer: (item: MessageQueueItem, forceInterrupt?: boolean) => void | Promise<void>;
  showSteerAction?: boolean;
  /** Native acknowledged steer: lets every queued row steer, not just the first. */
  nativeSteerAvailable?: boolean;
  /** Optional per-row steer eligibility (for example, false when a row's config differs from the active turn). */
  canSteerItem?: (item: MessageQueueItem) => boolean;
  sendWhileIdle?: boolean;
  /** Row currently handing off to the execution owner (interrupting / finalizing). */
  pendingSendCid?: string | null;
  /** Additional rows whose Send / Steer submission is currently in flight. */
  pendingSendCids?: ReadonlySet<string>;
  renderItemFooter?: (item: MessageQueueItem) => ReactNode;
  /** A sender face per row; omitted when the queue has a single sender. */
  renderSenderAvatar?: (item: MessageQueueItem) => ReactNode;
  /** How each row's frozen run configuration reads, for its details and tag. */
  describeRunConfig?: (item: MessageQueueItem) => QueuedRunConfigSummary | undefined;
  /** Dedicated reservations, kept out of the executable mq list. */
  scheduledItems?: readonly ScheduledQueueItem[];
  onOpenScheduled?: (item: ScheduledQueueItem) => void;
  onEditScheduledTime?: (item: ScheduledQueueItem) => void;
  onCancelScheduled?: (item: ScheduledQueueItem) => void;
  footerPosition?: 'below' | 'start' | 'end' | 'inline';
  roomy?: boolean | 'airy';
  title?: string;
  className?: string;
  xstyle?: stylex.StyleXStyles;
};

const FADE_PX = 20;
const DARK_SCOPE =
  ':where(.dark, .dark *, .dark-scope, .dark-scope *):not(:where(.light-scope, .light-scope *))';
/** The list scrolls inside this. The mask must not live on the scroller. */
const LIST_MAX_HEIGHT = 'min(25vh, 240px)';
/** Below this sheet width, row actions fold into one More button. */
const INLINE_ACTIONS_MIN_WIDTH = 520;
const TOUCH = '@media (pointer: coarse), (max-width: 600px)';
const COARSE = '@media (pointer: coarse)';

function readCoarsePointer(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(pointer: coarse)').matches
  );
}

/**
 * Native Capacitor shells (iOS/Android) and coarse-pointer touch devices keep
 * touch queue interactions (40 × 36 More menu, no drag handle) even in wide
 * landscape viewports where `useIsMobile()` or `(max-width: 600px)` is false.
 */
function useIsTouchQueue(): boolean {
  const [coarsePointer, setCoarsePointer] = useState(readCoarsePointer);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return undefined;
    }
    const mql = window.matchMedia('(pointer: coarse)');
    const update = () => setCoarsePointer(mql.matches);
    mql.addEventListener?.('change', update);
    update();
    return () => {
      mql.removeEventListener?.('change', update);
    };
  }, []);

  return isNativeAppShell() || coarsePointer;
}

/** Move focus onto the disclosure without leaving the iOS focus ring up. */
function focusQueueDisclosure(element: HTMLElement) {
  // `focusVisible` is not in this project's DOM lib yet. Passing it keeps
  // browsers that understand it from painting the ring after a tap.
  element.focus({ preventScroll: true, focusVisible: false } as FocusOptions);
}

const styles = stylex.create({
  sheet: {
    overflow: 'hidden',
    borderTopLeftRadius: '0.75rem',
    borderTopRightRadius: '0.75rem',
    borderBottomLeftRadius: 0,
    borderBottomRightRadius: 0,
    cornerShape: corner.round,
    borderTopWidth: '0.5px',
    borderRightWidth: '0.5px',
    borderBottomWidth: 0,
    borderLeftWidth: '0.5px',
    borderStyle: 'solid',
    borderColor: {
      default: 'hsl(var(--foreground) / 0.085)',
      [DARK_SCOPE]: 'hsl(0 0% 100% / 0.08)',
    },
    boxShadow: {
      default: 'none',
      [DARK_SCOPE]: 'inset 0 1px 0 hsl(0 0% 100% / 0.04)',
    },
    backgroundColor: {
      default: 'color-mix(in oklab, hsl(var(--background)) 55%, hsl(var(--card)))',
      [DARK_SCOPE]: colors.elevatedBackground,
    },
  },
  joinedSheet: { paddingBottom: space[4], marginBottom: `calc(-1 * ${space[4]})` },
  dockedSheet: {
    borderTopLeftRadius: 0,
    borderTopRightRadius: 0,
    borderBottomLeftRadius: 0,
    borderBottomRightRadius: 0,
    borderTopWidth: 0,
    borderRightWidth: 0,
    borderBottomWidth: 0,
    borderLeftWidth: 0,
    borderStyle: 'none',
    boxShadow: 'none',
    backgroundColor: 'transparent',
  },
  // The header's chevron sits in the rows' 16 px gutter, so the disclosure,
  // the indices and the Scheduled label share one left edge.
  // A tap focuses the header so folding does not blur-save a row draft. On
  // iOS that focus keeps the inset ring, which reads as a blue box around the
  // sheet. Coarse pointers skip it; a keyboard still gets it.
  header: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    width: '100%',
    minHeight: { default: 30, [TOUCH]: 32 },
    paddingInline: `calc(${space[1]} + ${space[1.5]})`,
    backgroundColor: 'transparent',
    color: colors.secondaryLabel,
    fontSize: text.footnoteSize,
    textAlign: 'start',
    cursor: 'pointer',
    boxShadow: {
      default: 'none',
      ':focus-visible': {
        default: `inset 0 0 0 2px ${colors.accent}`,
        [COARSE]: 'none',
      },
    },
  },
  touchHeader: { minHeight: 32 },
  chevron: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
    width: 16, // the rows' gutter
    transitionProperty: 'transform',
    transitionDuration: duration.regular,
    transitionTimingFunction: ease.standard,
    transform: 'rotate(-90deg)',
  },
  chevronOpen: { transform: 'none' },
  title: { fontWeight: 500, color: colors.label, opacity: 0.86 },
  count: { color: colors.secondaryLabel, fontVariantNumeric: 'tabular-nums' },
  status: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: space[2],
    marginInlineStart: 'auto',
    fontSize: text.footnoteSize,
    color: colors.secondaryLabel,
  },
  failed: { color: colors.destructive },
  scrollRegion: { overflowY: 'auto' },
});

export function MessageQueueDisplay({
  sessionId,
  items: sourceItems,
  onRemove,
  onReorder,
  onEditStart,
  editingCid = null,
  onFocusEdit,
  onPendingEditDiscarded,
  onEditPendingEdit,
  onEditPendingSend,
  onSteer,
  showSteerAction = false,
  nativeSteerAvailable = false,
  canSteerItem,
  sendWhileIdle = false,
  pendingSendCid = null,
  pendingSendCids,
  renderItemFooter,
  renderSenderAvatar,
  describeRunConfig,
  scheduledItems: dedicatedScheduledItems = [],
  onOpenScheduled,
  onEditScheduledTime,
  onCancelScheduled,
  footerPosition = 'below',
  roomy = false,
  title,
  className,
  xstyle,
}: MessageQueueDisplayProps) {
  const { t } = useTranslation();
  const scrollRef = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(true);
  const [removing, setRemoving] = useState<ReadonlySet<string>>(() => new Set());
  const [overflow, setOverflow] = useState(NO_SCROLL_EDGE_OVERFLOW);
  const [compact, setCompact] = useState(false);
  const touch = useIsTouchQueue();
  const dockMode = useQueueDockMode();
  const isDockedInInfoBar = dockMode === 'infobar';

  const items = sourceItems;
  const ordinaryItems = sourceItems;
  const dedicatedScheduled = useMemo(
    () => [...dedicatedScheduledItems].sort((a, b) => a.at - b.at),
    [dedicatedScheduledItems]
  );
  const pending = usePendingQueueRecords(sessionId, items);
  const pendingEdits = usePendingQueueEdits(sessionId);
  const pendingActions = usePendingQueueActions();
  const rowCount = items.length + pending.length + dedicatedScheduled.length;
  const sending = pending.filter((record) => !isSavedQueueEdit(record));
  const failedCount = sending.filter((record) => record.error).length;
  const onlyScheduled = items.length + pending.length === 0 && dedicatedScheduled.length > 0;
  const allPaused =
    items.length + pending.length > 0 && sending.length === 0 && items.every((item) => item.paused);
  const queuedCount = allPaused ? 0 : items.length + sending.length;
  const pausedCount = items.length + pending.length - queuedCount;
  const scheduledFailedCount = dedicatedScheduled.filter((item) => item.state === 'failed').length;
  const preparingCount = sending.length - failedCount;

  const itemIds = useMemo(() => ordinaryItems.map((item) => item.$cid), [ordinaryItems]);
  const canReorder = ordinaryItems.length > 1;

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );

  const updateOverflow = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const next = readScrollEdgeOverflow(el);
    setOverflow((current) => (scrollEdgeOverflowEquals(current, next) ? current : next));
    setCompact(el.clientWidth > 0 && el.clientWidth < INLINE_ACTIONS_MIN_WIDTH);
  }, []);

  useLayoutEffect(() => {
    updateOverflow();
  }, [dedicatedScheduled.length, editingCid, expanded, items, pending.length, updateOverflow]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return undefined;
    const handler = () => updateOverflow();
    el.addEventListener('scroll', handler, { passive: true });
    const cleanupResizeObserver = observeResizeOnAnimationFrame(el, handler);
    return () => {
      el.removeEventListener('scroll', handler);
      cleanupResizeObserver();
    };
  }, [updateOverflow]);

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      const overId = event.over?.id;
      if (!overId) return;
      const activeCid = String(event.active.id);
      const overCid = String(overId);
      if (activeCid === overCid || !itemIds.includes(activeCid) || !itemIds.includes(overCid))
        return;
      void onReorder(activeCid, overCid);
    },
    [onReorder, itemIds]
  );

  if (rowCount === 0) {
    return null;
  }

  const editBlocked = editingCid !== null;
  const renderRow = (item: MessageQueueItem, index: number) => {
    // A pending enqueue gets a new container id while removal waits its turn.
    const removalId = item.userTurnId || item.$cid;
    const pendingEdit = pendingEdits.get(item.$cid);
    const pendingProgress = pendingEdit ? deriveSessionSendProgress(pendingEdit) : null;
    return (
      <MessageQueueRow
        key={item.$cid}
        sessionId={sessionId}
        item={item}
        footer={renderItemFooter?.(item)}
        footerPosition={touch ? 'inline' : footerPosition}
        roomy={roomy}
        compact={compact}
        touch={touch}
        onMoveToTop={index > 0 ? () => onReorder(item.$cid, items[0]!.$cid) : undefined}
        index={index}
        isFirst={index === 0}
        showSteerAction={showSteerAction}
        nativeSteerAvailable={canSteerItem ? canSteerItem(item) : nativeSteerAvailable}
        sendWhileIdle={sendWhileIdle}
        sending={pendingSendCid === item.$cid || Boolean(pendingSendCids?.has(item.$cid))}
        canReorder={canReorder}
        isEditing={editingCid === item.$cid}
        editBlocked={editBlocked}
        pendingEdit={
          pendingEdit && pendingProgress
            ? {
                progress: pendingProgress.totalBytes > 0 ? pendingProgress.progress : null,
                error: pendingEdit.error,
                busy: pendingActions.busyId === pendingEdit.id,
                onRetry: () => void pendingActions.run(pendingEdit, 'retry'),
                onEdit:
                  onEditPendingEdit && !editBlocked
                    ? () => {
                        void pendingActions.run(pendingEdit, 'cancel').then((ok) => {
                          if (ok) return onEditPendingEdit(item, pendingEdit);
                          return undefined;
                        });
                      }
                    : undefined,
                onCancel: () => {
                  void pendingActions.run(pendingEdit, 'cancel').then((ok) => {
                    if (ok) return onPendingEditDiscarded?.(item);
                    return undefined;
                  });
                },
              }
            : undefined
        }
        onStartEdit={(nextItem) => {
          void onEditStart(nextItem);
        }}
        onFocusEdit={onFocusEdit}
        removing={removing.has(removalId)}
        onRemove={async (cid) => {
          setRemoving((current) => new Set(current).add(removalId));
          try {
            await onRemove(cid);
          } finally {
            setRemoving((current) => {
              const next = new Set(current);
              next.delete(removalId);
              return next;
            });
          }
        }}
        onSteer={onSteer}
        senderAvatar={renderSenderAvatar?.(item)}
        runConfig={describeRunConfig?.(item)}
      />
    );
  };

  const fadeMask = buildScrollEdgeFadeMask(overflow, FADE_PX);
  const sheetProps = stylex.props(
    styles.sheet,
    isDockedInInfoBar ? styles.dockedSheet : roomy && styles.joinedSheet,
    xstyle
  );

  // When standalone, a sheet tucked onto the composer below (rounded top,
  // square open bottom). When docked inside SessionInfoBar's unified tray,
  // the tray owns the outer shell, fill, hairline, and radius.
  return (
    <Tooltip.Provider>
      <Collapsible.Root
        open={expanded}
        onOpenChange={setExpanded}
        data-queue-dock={dockMode}
        className={cn(sheetProps.className, className)}
        style={sheetProps.style}
      >
        <Collapsible.Trigger
          {...stylex.props(styles.header, touch && styles.touchHeader)}
          data-message-queue-toggle=""
          onPointerDown={(event) => {
            if (event.button === 0) focusQueueDisclosure(event.currentTarget);
          }}
          onClick={(event) => focusQueueDisclosure(event.currentTarget)}
        >
          <span {...stylex.props(styles.chevron, expanded && styles.chevronOpen)}>
            <ChevronDown size={14} strokeWidth={1.75} aria-hidden="true" />
          </span>
          <span {...stylex.props(styles.title)}>
            {title ??
              (onlyScheduled
                ? t('sessions.messageQueue.scheduledTitle', 'Scheduled')
                : allPaused
                  ? t('sessions.messageQueue.pausedTitle', 'Paused drafts')
                  : t('sessions.messageQueue.upNext', 'Up next'))}
          </span>
          {!title && !onlyScheduled && (
            <span {...stylex.props(styles.count)}>
              {[
                queuedCount > 0
                  ? t('sessions.messageQueue.queuedCount', {
                      count: queuedCount,
                      defaultValue: '{{count}} queued',
                    })
                  : null,
                pausedCount > 0
                  ? t('sessions.messageQueue.pausedCount', {
                      count: pausedCount,
                      defaultValue: '{{count}} paused',
                    })
                  : null,
                dedicatedScheduled.length > 0
                  ? t('sessions.messageQueue.scheduledCount', {
                      count: dedicatedScheduled.length,
                      defaultValue: '{{count}} scheduled',
                    })
                  : null,
              ]
                .filter(Boolean)
                .join(' · ')}
            </span>
          )}
          {!expanded && (sending.length > 0 || scheduledFailedCount > 0) ? (
            <span role="status" {...stylex.props(styles.status)}>
              {failedCount > 0 ? (
                <span {...stylex.props(styles.failed)}>
                  {t('sessions.messageQueue.failedCount', { count: failedCount })}
                </span>
              ) : null}
              {preparingCount > 0 ? (
                <span>{t('sessions.messageQueue.preparingCount', { count: preparingCount })}</span>
              ) : null}
              {scheduledFailedCount > 0 ? (
                <span {...stylex.props(styles.failed)}>
                  {t('sessions.messageQueue.scheduledFailedCount', {
                    count: scheduledFailedCount,
                    defaultValue: '{{count}} scheduled not sent',
                  })}
                </span>
              ) : null}
            </span>
          ) : null}
        </Collapsible.Trigger>

        <Collapsible.Panel keepMounted>
          {/* Mask the viewport, scroll the child. WKWebView paints an
              `overflow: auto` element that also carries `mask-image` as a
              solid black tile — the queued list, with one line peeking out. */}
          <div
            style={{
              maxHeight: LIST_MAX_HEIGHT,
              overflow: 'hidden',
              maskImage: fadeMask,
              WebkitMaskImage: fadeMask,
            }}
          >
            <div
              ref={scrollRef}
              data-message-queue-scroll-region=""
              {...stylex.props(queueSurface.list, styles.scrollRegion)}
              style={{ maxHeight: LIST_MAX_HEIGHT }}
            >
              <DndContext
                sensors={sensors}
                collisionDetection={closestCenter}
                onDragEnd={handleDragEnd}
              >
                <SortableContext items={itemIds} strategy={verticalListSortingStrategy}>
                  {ordinaryItems.map(renderRow)}
                </SortableContext>
                {/* Local rows stay outside the sortable list: they are not queue items
                yet, and the real item is appended at exactly this position. */}
                {pending.map((record, index) => (
                  <PendingQueueRow
                    key={record.id}
                    record={record}
                    index={ordinaryItems.length + index}
                    touch={touch}
                    busy={pendingActions.busyId === record.id}
                    onRetry={() => void pendingActions.run(record, 'retry')}
                    onEdit={
                      onEditPendingSend
                        ? () =>
                            void pendingActions.runAction(record.id, () =>
                              onEditPendingSend(record)
                            )
                        : undefined
                    }
                    onCancel={() => void pendingActions.run(record, 'cancel')}
                  />
                ))}
                {!onlyScheduled && dedicatedScheduled.length > 0 ? (
                  <div {...stylex.props(queueSurface.sectionLabel)}>
                    {t('sessions.messageQueue.scheduledTitle', 'Scheduled')}
                  </div>
                ) : null}
                {dedicatedScheduled.map((item) => (
                  <ScheduledQueueRow
                    key={item.scheduleId}
                    item={item}
                    roomy={roomy}
                    compact={compact}
                    touch={touch}
                    onOpen={onOpenScheduled}
                    onEditTime={onEditScheduledTime}
                    onCancel={onCancelScheduled}
                  />
                ))}
              </DndContext>
            </div>
          </div>
        </Collapsible.Panel>
      </Collapsible.Root>
    </Tooltip.Provider>
  );
}
