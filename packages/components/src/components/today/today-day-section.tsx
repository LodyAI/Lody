import * as stylex from '@stylexjs/stylex';
import { useRailPageHeader } from '../workspace-frame';
import { Check, CheckCircle2, ChevronRight, Circle, MoreHorizontal, Plus } from 'lucide-react';
import {
  Fragment,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent,
  type ReactNode,
} from 'react';
import { flushSync } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { getTodayDocId, type TodayDate, type TodayNodeId, type TodayNodeView } from '@lody/shared';
import { Button } from '@lody/ui/button';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { TodayEditorContext, useTodayEditor } from './editor/today-editor-context';
import { defaultRangeExtractor, useVirtualizer, type Range } from '@tanstack/react-virtual';
import { TodayMentionDecorators } from './editor/today-mention-decorators';
import { TODAY_INDENT_PX, type TodayEditorController } from './editor/today-editor-controller';
import { offsetFromPoint } from './editor/caret-geometry';
import { TodayMention, todayMentionGaps } from './today-session-mention';
import { findTodayLinks, todayEmbedFor } from './today-links';
import { TodayImageView, TodayPendingImageView } from './today-image-view';
import type { TodayPendingUpload } from './editor/today-image-uploads';
import {
  TodayCodeBlock,
  TodayTableView,
  todayCodeEditorProps,
  type TodayTableEditing,
} from './today-rich-blocks';
import {
  openTodayLink,
  TodayEmbedView,
  TodayLinkedText,
  todayLinkTarget,
} from './today-links-view';
import type { TodayPageStore } from '@/lib/today/today-page-store';
import type { TodayPageStoreCache } from '../../providers/today-page-store-cache';
import { formatTodayHeading } from './today-stream';
import { markTodayWindowBoot } from '@/lib/today/today-window-boot-timeline';
import {
  TodayMobileContext,
  TodayMoreAtEndContext,
  todayMobileIndentPx,
  todayMobileMarkerX,
  todayOutline,
  todaySurfaceMarker,
} from './outline.stylex';

const styles = stylex.create({
  section: { display: 'flex', flexDirection: 'column', gap: space[1], paddingBlock: space[3] },
  header: {
    display: 'flex',
    alignItems: 'baseline',
    gap: space[2],
    fontSize: text.headlineSize,
    lineHeight: text.headlineLeading,
    fontWeight: 600,
    color: colors.label,
  },
  headerMeta: { fontWeight: 400, color: colors.secondaryLabel },
  headerButton: {
    display: 'inline-flex',
    alignItems: 'baseline',
    gap: space[2],
    padding: 0,
    borderWidth: 0,
    background: 'none',
    font: 'inherit',
    color: 'inherit',
    cursor: 'pointer',
    textAlign: 'start',
    textDecorationLine: { default: 'none', ':hover': 'underline' },
    textDecorationColor: colors.tertiaryLabel,
    textUnderlineOffset: '4px',
  },
  rowTitle: { marginInlineStart: 0, position: 'relative' },
  titleText: {
    fontSize: text.headlineSize,
    lineHeight: text.headlineLeading,
    fontWeight: 600,
  },
  zoomGone: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minHeight: 28,
    fontSize: text.bodySize,
    color: colors.secondaryLabel,
  },
  more: {
    position: 'absolute',
    top: 0,
    width: 16,
    height: 28,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 0,
    borderWidth: 0,
    borderRadius: radius.mini,
    background: 'none',
    color: { default: colors.tertiaryLabel, ':hover': colors.label },
    cursor: 'pointer',
    opacity: {
      default: 0,
      [stylex.when.ancestor(':hover')]: 1,
      ':focus-visible': 1,
    },
    transitionProperty: 'opacity',
    transitionDuration: '100ms',
  },
  outline: { display: 'flex', flexDirection: 'column', minHeight: 28 },
  row: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: space[1],
    minHeight: 28,
    borderRadius: radius.mini,
    // Hang the fold toggle in the margin (`todayOutline.foldOverhang`).
    marginInlineStart: `calc(-1 * ${todayOutline.foldOverhang})`,
    position: 'relative',
  },
  // 12px wide and flush against the bullet box (the negative end margin takes
  // back the row gap), so its centre is 14px left of the dot's. Its hit area
  // (the `::before`) reaches 6px further left into the empty margin and stops
  // 2px short of the bullet, whose own hit area is inset 1px: a 3px dead gap
  // between the two. Only the glyph rotates, so an open toggle's box never
  // turns sideways over the bullet. On plain rows it shows only while its line
  // is hovered, focused from the keyboard or being edited (a folded plain node
  // keeps its ringed dot as the resting cue); a folded to-do has no bullet, so
  // its toggle stays visible at rest.
  fold: {
    position: 'relative',
    width: 12,
    height: 28,
    marginInlineEnd: `calc(-1 * ${space[1]})`,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    color: colors.tertiaryLabel,
    background: 'none',
    borderWidth: 0,
    padding: 0,
    cursor: 'pointer',
    flexShrink: 0,
    opacity: {
      default: 0,
      [stylex.when.ancestor(':hover')]: 1,
      ':focus-visible': 1,
    },
    transitionProperty: 'opacity',
    transitionDuration: '100ms',
    pointerEvents: 'none',
    '::before': {
      content: '""',
      position: 'absolute',
      top: 0,
      bottom: 0,
      left: -6,
      right: 2,
      pointerEvents: 'auto',
    },
  },
  foldShown: { opacity: 1 },
  foldHidden: { visibility: 'hidden' },
  foldOpen: { transform: 'rotate(90deg)' },
  bullet: {
    position: 'relative',
    pointerEvents: 'none',
    '::before': {
      content: '""',
      position: 'absolute',
      top: 0,
      bottom: 0,
      left: 1,
      right: 1,
      pointerEvents: 'auto',
    },
    width: 16,
    height: 28,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  halo: {
    width: 16,
    height: 16,
    borderRadius: radius.full,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    position: 'relative',
    pointerEvents: 'auto',
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
    transitionProperty: 'background-color',
    transitionDuration: '100ms',
  },
  // Where the first child's fold toggle would sit (see `fold`).
  foldSpace: { width: 12, marginInlineEnd: `calc(-1 * ${space[1]})`, flexShrink: 0 },
  addChild: {
    width: '100%',
    background: 'none',
    borderWidth: 0,
    padding: 0,
    font: 'inherit',
    textAlign: 'start',
    cursor: 'text',
  },
  addChildPlus: {
    color: { default: colors.tertiaryLabel, ':hover': colors.secondaryLabel },
    opacity: {
      default: 0,
      [stylex.when.ancestor(':hover', todaySurfaceMarker)]: 1,
      '@media (hover: none)': 1,
    },
    transitionProperty: 'opacity, background-color',
  },
  addNodePlus: {
    color: { default: colors.tertiaryLabel, ':hover': colors.secondaryLabel },
    opacity: {
      default: 0,
      [stylex.when.ancestor(':hover')]: 1,
      '@media (hover: none)': 1,
    },
    transitionProperty: 'opacity, background-color',
  },
  dot: { width: 6, height: 6, borderRadius: radius.full, backgroundColor: colors.secondaryLabel },
  dotFolded: { boxShadow: `0 0 0 4px ${colors.selectedFill}` },
  dotQuiet: {
    opacity: { default: 0, [stylex.when.ancestor(':hover')]: 1 },
    transitionProperty: 'opacity',
    transitionDuration: '100ms',
  },
  check: {
    width: 16,
    height: 28,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    cursor: 'pointer',
  },
  checkBox: {
    boxSizing: 'border-box',
    width: 14,
    height: 14,
    borderRadius: 4,
    borderWidth: 1.5,
    borderStyle: 'solid',
    borderColor: { default: colors.tertiaryLabel, ':hover': colors.secondaryLabel },
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
  },
  checkBoxDone: {
    backgroundColor: colors.selectedFill,
    borderColor: { default: colors.separator, ':hover': colors.tertiaryLabel },
    color: colors.secondaryLabel,
  },
  textDone: { color: colors.secondaryLabel, textDecorationLine: 'line-through' },
  body: { flex: 1, minWidth: 0 },
  text: {
    flex: 1,
    minWidth: 0,
    paddingBlock: 4,
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    color: colors.label,
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  },
  placeholder: { color: colors.tertiaryLabel, cursor: 'text' },
  failed: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    fontSize: text.bodySize,
    color: colors.secondaryLabel,
  },
  editable: { outline: 'none', cursor: 'text' },
  handle: { cursor: 'pointer', touchAction: 'none' },
  blockSelected: { backgroundColor: `color-mix(in srgb, ${colors.accent} 14%, transparent)` },
  blockSelectedMobile: {
    boxShadow: `-8px 0 0 0 color-mix(in srgb, ${colors.accent} 14%, transparent), 8px 0 0 0 color-mix(in srgb, ${colors.accent} 14%, transparent)`,
  },
  selectMarkOn: { color: colors.onAccent, fill: colors.accent, flexShrink: 0 },
  selectMarkOff: { color: colors.tertiaryLabel, flexShrink: 0 },
  joinTop: { borderTopLeftRadius: 0, borderTopRightRadius: 0 },
  joinBottom: { borderBottomLeftRadius: 0, borderBottomRightRadius: 0 },
  sectionMobile: { gap: 0, paddingBlock: 0, paddingTop: '20px', paddingBottom: space[1] },
  headerMobile: {
    fontSize: text.titleSize,
    lineHeight: text.titleLeading,
    paddingBottom: space[1.5],
    letterSpacing: '-0.01em',
  },
  headerMetaMobile: { fontSize: text.headlineSize, letterSpacing: 0 },
  rowMobile: {
    marginInlineStart: 0,
    minHeight: todayOutline.mobileRow,
    alignItems: 'flex-start',
    gap: 0,
    borderRadius: radius.small,
    WebkitTouchCallout: 'none',
  },
  guideLine: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    width: 1,
    marginLeft: '-0.5px',
    backgroundColor: colors.separator,
    pointerEvents: 'none',
  },
  guideLineActive: {
    width: 2,
    marginLeft: '-1px',
    backgroundColor: colors.accent,
  },
  mobileGutterBtn: {
    position: 'relative',
    width: todayOutline.mobileSlot,
    height: todayOutline.mobileRow,
    marginInlineEnd: todayOutline.mobileSlotGap,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    padding: 0,
    borderWidth: 0,
    background: 'none',
    cursor: 'pointer',
    WebkitTapHighlightColor: 'transparent',
    '::before': {
      content: '""',
      position: 'absolute',
      top: -2,
      bottom: -2,
      left: -12,
      right: -2,
    },
  },
  mobileGutterBtnEdge: { '::before': { left: -8 } },
  mobileTodoSlot: {
    width: todayOutline.mobileCheckbox,
    marginInlineEnd: todayOutline.mobileCheckboxGap,
    '::before': { left: -4, right: `calc(-1 * ${todayOutline.mobileCheckboxGap})` },
  },
  mobileDot: { width: 6, height: 6 },
  mobileTreeGlyph: {
    color: colors.secondaryLabel,
    transitionProperty: 'transform',
    transitionDuration: { default: '150ms', '@media (prefers-reduced-motion: reduce)': '0s' },
  },
  mobileCheckBox: {
    boxSizing: 'border-box',
    width: 18,
    height: 18,
    borderRadius: 5,
    borderWidth: 1.5,
    borderStyle: 'solid',
    borderColor: colors.tertiaryLabel,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
  },
  mobileCheckBoxDone: {
    borderColor: 'transparent',
    backgroundColor: colors.selectedFill,
    color: colors.secondaryLabel,
  },
  mobileText: {
    fontSize: text.headlineSize,
    minHeight: todayOutline.mobileRow,
    boxSizing: 'border-box',
    lineHeight: todayOutline.mobileLineHeight,
    paddingBlock: todayOutline.mobilePadBlock,
  },
  mobileTextDone: { color: colors.tertiaryLabel },
  mobileHeroText: {
    fontSize: '22px',
    lineHeight: '30px',
    fontWeight: 650,
    letterSpacing: '-0.015em',
    paddingTop: space[2],
    paddingBottom: space[2],
  },
  mobileAppendZone: {
    width: '100%',
    minHeight: todayOutline.mobileHit,
    borderWidth: 0,
    background: 'none',
    cursor: 'text',
  },
});

/**
 * One day of the stream. The page document is opened while the section is near
 * the viewport and released when it scrolls far away; a registered day found
 * empty after syncing reports itself so the stream can skip it.
 */
export function TodayDaySection(props: {
  cache: TodayPageStoreCache;
  userId: string;
  date: TodayDate;
  today: TodayDate;
  isTop: boolean;
  onPageReady?: () => void;
  /** A day's synced page is empty (skipped from the stream), or holds content again. */
  onEmptyChange: (date: TodayDate, empty: boolean) => void;
  /** Shows only this node and its subtree, under its text as the title. */
  zoomRoot?: TodayNodeId | null;
  /** The date heading opens this day alone. */
  onOpenDay?: (date: TodayDate) => void;
}) {
  const { t, i18n } = useTranslation();
  const railHeader = useRailPageHeader();
  const ref = useRef<HTMLElement | null>(null);
  const page = useNearViewportPage(
    ref,
    props.cache,
    getTodayDocId(props.userId, props.date),
    props.isTop
  );
  const { onPageReady } = props;
  useLayoutEffect(() => {
    if (page.store || page.failed) onPageReady?.();
  }, [onPageReady, page.store, page.failed]);
  const heading = formatTodayHeading(props.date, props.today, i18n.language);
  const { onOpenDay, date } = props;
  const mobile = useContext(TodayMobileContext);
  const label = (
    <>
      {heading.isToday ? t('today.title', 'Today') : heading.date}
      <span {...stylex.props(styles.headerMeta, mobile && styles.headerMetaMobile)}>
        {heading.meta}
      </span>
    </>
  );
  return (
    <section
      ref={ref}
      {...stylex.props(
        styles.section,
        mobile && styles.sectionMobile,
        props.isTop && !mobile && railHeader?.firstRow
      )}
      data-today-date={props.date}
    >
      {props.zoomRoot ? null : (
        <h2 {...stylex.props(styles.header, mobile && styles.headerMobile)}>
          {onOpenDay ? (
            <button
              type="button"
              {...stylex.props(styles.headerButton)}
              aria-label={t('today.openDay', 'Open {{date}} alone', { date: heading.date })}
              onClick={() => onOpenDay(date)}
            >
              {label}
            </button>
          ) : (
            label
          )}
        </h2>
      )}
      {page.store ? (
        <TodayStaticOutline
          store={page.store}
          isTop={props.isTop}
          onEmptyChange={props.onEmptyChange}
          zoomRoot={props.zoomRoot ?? null}
        />
      ) : page.failed ? (
        <div {...stylex.props(styles.outline, styles.failed)} role="alert">
          {t('today.pageOpenFailed', "Couldn't open this day.")}
          <Button size="small" variant="ghost" onClick={page.retry}>
            {t('common.retry', 'Retry')}
          </Button>
        </div>
      ) : (
        <div {...stylex.props(styles.outline)} />
      )}
    </section>
  );
}

function TodayStaticOutline(props: {
  store: TodayPageStore;
  zoomRoot: TodayNodeId | null;
  isTop: boolean;
  /** A day's synced page is empty (skipped from the stream), or holds content again. */
  onEmptyChange: (date: TodayDate, empty: boolean) => void;
}) {
  const { t } = useTranslation();
  const { store, isTop, onEmptyChange } = props;
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const controller = useTodayEditor();
  useEffect(() => controller?.registerDay(store.date, store), [controller, store]);
  useEffect(() => {
    if (!isTop) return undefined;
    markTodayWindowBoot('page-acquired');
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        markTodayWindowBoot('content-painted');
      });
    });
    void store.synced.then(() => markTodayWindowBoot('page-synced'));
    return () => cancelAnimationFrame(frame);
  }, [isTop, store]);
  useEffect(() => {
    if (isTop) return undefined;
    let cancelled = false;
    void store.synced.then(() => {
      if (!cancelled && store.getSnapshot().isEmpty) onEmptyChange(store.date, true);
    });
    return () => {
      cancelled = true;
    };
  }, [isTop, onEmptyChange, store]);
  // A day once found empty and written again (e.g. opened from the calendar)
  // must show in the stream again.
  useEffect(() => {
    if (!snapshot.isEmpty) onEmptyChange(store.date, false);
  }, [onEmptyChange, snapshot.isEmpty, store.date]);

  const mobile = useContext(TodayMobileContext);
  if (props.zoomRoot) return <TodayZoomedOutline store={store} root={props.zoomRoot} />;
  if (snapshot.visible.length === 0) {
    return (
      <div {...stylex.props(styles.outline)}>
        <TodayRow node={null} store={store} active={false} selected={false} />
        <TodayPendingImages store={store} anchor={null} />
      </div>
    );
  }
  const writable = !!controller && !controller.readOnly;
  const appendZone =
    mobile && isTop && writable ? (
      <button
        type="button"
        aria-label={t('today.empty', 'Write something…')}
        data-today-mobile-append=""
        {...stylex.props(styles.mobileAppendZone)}
        onClick={() => {
          if (!controller || controller.readOnly) return;
          const lastRoot = store.outline.childIds(null).at(-1);
          const lastNode = lastRoot ? store.outline.getNode(lastRoot) : undefined;
          if (lastNode && !lastNode.text && !lastNode.hasChildren && !lastNode.todo) {
            flushSync(() => controller.activate(store, lastNode.id, 0));
            controller.getEditorRoot()?.focus({ preventScroll: true });
            return;
          }
          const focus = store.undo.structural(() =>
            store.outline.paste({ kind: 'page-end' }, [{ text: '', children: [] }])
          );
          flushSync(() => controller.apply(store, focus));
          controller.getEditorRoot()?.focus({ preventScroll: true });
        }}
      />
    ) : null;
  const last = snapshot.visible.at(-1)!;
  // Desktop: a "+" where the next node would go, once the last node holds something.
  const appendRow =
    !mobile && writable && (last.text || last.block || last.image || last.todo) ? (
      <TodayAddRow
        label={t('today.addNode', 'Add a node')}
        onAdd={() => controller.appendNode(store)}
      />
    ) : null;
  if (snapshot.visible.length >= TODAY_VIRTUALIZE_FROM) {
    return (
      <>
        <TodayVirtualOutline store={store} />
        <TodayPendingImages store={store} anchor={null} />
        {appendRow}
        {appendZone}
      </>
    );
  }
  return (
    <div {...stylex.props(styles.outline)} role="tree">
      {snapshot.visible.map((node, index) => (
        <TodayRow
          key={node.id}
          store={store}
          {...rowState(controller, store, snapshot.visible, index)}
        />
      ))}
      <TodayPendingImages store={store} anchor={null} />
      {appendRow}
      {appendZone}
    </div>
  );
}

/** Pages with at least this many visible rows render only the rows near the viewport. */
export const TODAY_VIRTUALIZE_FROM = 200;

/**
 * A node zoomed into: its text as the title (a row of its own, without a
 * bullet), then its subtree from depth 0 — virtualized like a large day.
 * Behavior: specs/today-outline.md (Focus view).
 */
function TodayZoomedOutline(props: { store: TodayPageStore; root: TodayNodeId }) {
  const { t } = useTranslation();
  const { store, root } = props;
  const controller = useTodayEditor();
  const readSubtree = useCallback(() => store.outline.getSubtree(root), [root, store]);
  const subtree = useSyncExternalStore(store.subscribe, readSubtree);
  const node = useMemo(() => {
    const view = subtree ? store.outline.getNode(root) : undefined;
    return view && { ...view, depth: 0 };
  }, [root, store, subtree]);
  if (!subtree || !node) {
    return (
      <div {...stylex.props(styles.zoomGone)} role="alert">
        {t('today.zoomGone', 'This node was deleted.')}
        <Button size="small" variant="ghost" onClick={() => controller?.onZoomOut?.()}>
          {t('today.zoomOut', 'Back to the parent')}
        </Button>
      </div>
    );
  }
  const rootSelected = !!controller?.isBlockSelected(store, root);
  return (
    <div {...stylex.props(styles.outline)} role="tree">
      <TodayRow
        node={node}
        store={store}
        title
        active={!!controller?.isActive(store, root)}
        selected={rootSelected}
        selecting={!!controller?.isMultiSelecting()}
      />
      {subtree.visible.length === 0 ? (
        <TodayAddChild store={store} parentId={root} />
      ) : subtree.visible.length >= TODAY_VIRTUALIZE_FROM ? (
        <TodayVirtualOutline store={store} zoomRoot={root} />
      ) : (
        subtree.visible.map((row, index) => (
          <TodayRow
            key={row.id}
            store={store}
            {...rowState(controller, store, subtree.visible, index)}
          />
        ))
      )}
    </div>
  );
}

/**
 * A zoomed node without children: a "+" where its first child's bullet would be,
 * shown while the surface is hovered. A click starts that child with the caret in it.
 */
function TodayAddChild(props: { store: TodayPageStore; parentId: TodayNodeId }) {
  const { t } = useTranslation();
  const controller = useTodayEditor();
  return (
    <TodayAddRow
      label={t('today.addChild', 'Add a child')}
      child
      onAdd={() => controller?.startPage(props.store, props.parentId)}
    />
  );
}

/**
 * A "+" in a bullet's place; a click adds that node. A zoomed node's first-child
 * prompt shows while the surface is hovered; a day's trailing "+" shows only while
 * its own row is hovered.
 */
function TodayAddRow(props: { label: string; child?: boolean; onAdd: () => void }) {
  return (
    <button
      type="button"
      {...stylex.props(stylex.defaultMarker(), styles.row, styles.addChild)}
      aria-label={props.label}
      tabIndex={-1}
      data-today-add-child={props.child ? '' : undefined}
      data-today-add-node={props.child ? undefined : ''}
      onPointerDown={(event) => event.preventDefault()}
      onClick={props.onAdd}
    >
      <span {...stylex.props(styles.foldSpace)} />
      <span {...stylex.props(styles.bullet)}>
        <span
          {...stylex.props(styles.halo, props.child ? styles.addChildPlus : styles.addNodePlus)}
        >
          <Plus size={12} strokeWidth={2.5} />
        </span>
      </span>
    </button>
  );
}

/** What a memoized row compares: its node and its editing and selection state. */
function rowState(
  controller: TodayEditorController | null,
  store: TodayPageStore,
  visible: readonly TodayNodeView[],
  index: number
) {
  const node = visible[index]!;
  const isSelected = (at: number) => {
    const other = visible[at];
    return !!other && !!controller?.isBlockSelected(store, other.id);
  };
  const selected = isSelected(index);
  return {
    node,
    active: !!controller?.isActive(store, node.id),
    selected,
    selecting: !!controller?.isMultiSelecting(),
    // A run of selected rows reads as one block: only its ends are rounded.
    joinsPrevious: selected && isSelected(index - 1),
    joinsNext: selected && isSelected(index + 1),
  };
}

/**
 * A large page: only the rows near the viewport (and the one being edited,
 * wherever it is) are mounted, positioned inside a box as tall as the whole
 * page. Rows are measured as they mount, so wrapped lines keep their height.
 */
function TodayVirtualOutline(props: { store: TodayPageStore; zoomRoot?: TodayNodeId }) {
  const { store, zoomRoot } = props;
  const readRows = useCallback(
    () => (zoomRoot ? (store.outline.getSubtree(zoomRoot) ?? EMPTY_ROWS) : store.getSnapshot()),
    [store, zoomRoot]
  );
  const snapshot = useSyncExternalStore(store.subscribe, readRows);
  const { visible, layout } = snapshot;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  /** Keys follow the rows' order, which changes only with the layout: typing keeps every measurement. */
  const getItemKey = useCallback((index: number) => visibleRef.current[index]!.id, [layout]);
  const controller = useTodayEditor();
  const outlineRef = useRef<HTMLDivElement | null>(null);
  const [scrollMargin, setScrollMargin] = useState(0);
  const scroller = useCallback(
    () => outlineRef.current?.closest<HTMLElement>('[data-today-scroller]') ?? null,
    []
  );
  useLayoutEffect(() => {
    const outline = outlineRef.current;
    const element = scroller();
    if (!outline || !element) return undefined;
    const update = () => {
      const margin =
        outline.getBoundingClientRect().top -
        element.getBoundingClientRect().top +
        element.scrollTop;
      setScrollMargin((previous) => (Math.abs(previous - margin) < 1 ? previous : margin));
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element.firstElementChild ?? element);
    return () => observer.disconnect();
  }, [scroller]);
  const activeIndex = useMemo(() => {
    if (!controller) return -1;
    return visible.findIndex((node) => controller.isActive(store, node.id));
  }, [controller, store, visible, controller?.getVersion()]);
  const rangeExtractor = useCallback(
    (range: Range) => {
      const indexes = defaultRangeExtractor(range);
      // The node being edited stays mounted: unmounting would end its editor and IME.
      if (activeIndex >= 0 && !indexes.includes(activeIndex)) {
        indexes.push(activeIndex);
        indexes.sort((a, b) => a - b);
      }
      return indexes;
    },
    [activeIndex]
  );
  const virtualizer = useVirtualizer<HTMLElement, HTMLDivElement>({
    count: visible.length,
    getScrollElement: scroller,
    estimateSize,
    overscan: 12,
    scrollMargin,
    getItemKey,
    rangeExtractor,
  });
  useEffect(
    () =>
      controller?.registerReveal(store, (nodeId) => {
        const index = visible.findIndex((node) => node.id === nodeId);
        if (index >= 0) virtualizer.scrollToIndex(index, { align: 'auto' });
      }),
    [controller, store, virtualizer, visible]
  );
  return (
    <div
      ref={outlineRef}
      role="tree"
      style={{ position: 'relative', height: virtualizer.getTotalSize() }}
    >
      {virtualizer.getVirtualItems().map((item) => (
        <div
          key={item.key}
          data-index={item.index}
          ref={virtualizer.measureElement}
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            right: 0,
            transform: `translateY(${item.start - scrollMargin}px)`,
          }}
        >
          <TodayRow store={store} {...rowState(controller, store, visible, item.index)} />
        </div>
      ))}
    </div>
  );
}

const EMPTY_ROWS = { visible: [], isEmpty: true, layout: {} };

/** A single-line row's height (the row's minimum). */
const TODAY_ROW_HEIGHT = 28;
const estimateSize = () => TODAY_ROW_HEIGHT;

const TodayRow = memo(function TodayRow(props: {
  node: TodayNodeView | null;
  store: TodayPageStore;
  active: boolean;
  selected: boolean;
  joinsPrevious?: boolean;
  joinsNext?: boolean;
  selecting?: boolean;
  /** The zoomed node's own row: its text as the view's title, without fold or bullet. */
  title?: boolean;
}) {
  const { t } = useTranslation();
  const { node, store, active, selected, title = false } = props;
  const controller = useContext(TodayEditorContext);
  const moreAtEnd = useContext(TodayMoreAtEndContext);
  const mobile = useContext(TodayMobileContext);
  const done = node?.todo === 'done';
  const block = title ? undefined : node?.block;
  const todoNode = node?.todo && !block ? node : null;
  const blank =
    !!node && !node.text.trim() && !node.hasChildren && !node.todo && !block && !node.image;
  const nodeText = node?.text;
  const embed = useMemo(
    () => (mobile || title || block || !nodeText ? null : todayEmbedFor(nodeText)),
    [mobile, title, block, nodeText]
  );
  const nodeId = node?.id;
  const tableEditing = useMemo<TodayTableEditing | undefined>(
    () =>
      controller && !controller.readOnly && nodeId && block?.kind === 'table' && !mobile
        ? {
            begin: () => controller.beginTableCell(),
            commit: (cell, value, move) =>
              controller.commitTableCell(store, nodeId, cell, value, move),
            edit: (edit) => {
              controller.editTable(store, nodeId, edit);
            },
            takePendingCell: () => controller.takePendingTableCell(store, nodeId),
          }
        : undefined,
    [controller, controller?.readOnly, nodeId, block?.kind, mobile, store]
  );
  const onLangChange = useMemo(
    () =>
      controller && !controller.readOnly && nodeId && block?.kind === 'code' && !mobile
        ? (lang: string) => controller.setCodeLang(store, nodeId, lang)
        : undefined,
    [controller, controller?.readOnly, nodeId, block?.kind, mobile, store]
  );
  const image = title ? undefined : node?.image;
  const imageEnv = controller?.imageEnv ?? null;
  const imageController = controller && !controller.readOnly ? controller : null;
  const imageView =
    node && image ? (
      <TodayImageView
        image={image}
        env={imageEnv}
        touch={mobile}
        onResize={
          imageController
            ? (width) => imageController.setNodeImageWidth(store, node.id, width)
            : undefined
        }
        onAltChange={
          imageController
            ? (alt) => imageController.setNodeImageAlt(store, node.id, alt)
            : undefined
        }
        onReplace={
          imageController?.imageEnv
            ? (file) => void imageController.replaceNodeImage(store, node.id, file)
            : undefined
        }
        onRemove={
          imageController ? () => imageController.removeNodeImage(store, node.id) : undefined
        }
      />
    ) : null;
  const pendingView = node && !title ? <TodayPendingImages store={store} anchor={node.id} /> : null;
  // Mobile rows put the text beside the gutter; an image needs a column under it.
  const wrapMobileImage = (content: ReactNode) =>
    imageView || pendingView ? (
      <div {...stylex.props(styles.body)}>
        {content}
        {imageView}
        {pendingView}
      </div>
    ) : (
      content
    );
  const selectionMode = mobile && !!props.selecting;
  const dropIndicator = mobile ? controller?.getDropIndicator() : null;
  const highlightedParentId = dropIndicator?.kind === 'line' ? dropIndicator.parentId : null;

  const holdRef = useRef<{
    timer: ReturnType<typeof setTimeout> | null;
    lifted: boolean;
    startX: number;
    startY: number;
    rowEl: HTMLElement;
    pointerId: number;
  } | null>(null);
  const suppressNextClickRef = useRef(false);
  // A long press ends in a click on whatever it started on: that click is not a tap.
  const consumeHoldClick = () => {
    if (!suppressNextClickRef.current) return false;
    suppressNextClickRef.current = false;
    return true;
  };
  const suppressDragClickRef = useRef(false);
  const dragClickTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearDragClickSuppression = useCallback(() => {
    if (dragClickTimerRef.current) {
      clearTimeout(dragClickTimerRef.current);
      dragClickTimerRef.current = null;
    }
    suppressDragClickRef.current = false;
  }, []);
  const suppressTrailingDragClick = () => {
    clearDragClickSuppression();
    suppressDragClickRef.current = true;
    // Clear after the pointerup/click event turn so an off-target drop never eats a later activation.
    dragClickTimerRef.current = setTimeout(() => {
      dragClickTimerRef.current = null;
      suppressDragClickRef.current = false;
    }, 0);
  };
  const consumeDragClick = () => {
    if (!suppressDragClickRef.current) return false;
    clearDragClickSuppression();
    return true;
  };

  const clearHold = useCallback(() => {
    const state = holdRef.current;
    if (state?.timer) clearTimeout(state.timer);
    holdRef.current = null;
  }, []);

  useEffect(
    () => () => {
      clearHold();
      clearDragClickSuppression();
    },
    [clearHold, clearDragClickSuppression]
  );

  const indentPx = mobile
    ? todayMobileIndentPx(node?.depth ?? 0)
    : (node?.depth ?? 0) * TODAY_INDENT_PX;

  const activateSync = (element: HTMLElement, x: number, y: number) => {
    if (!controller) return;
    if (!node) {
      flushSync(() => controller.startPage(store));
      controller.getEditorRoot()?.focus({ preventScroll: true });
      return;
    }
    const offset = offsetFromPoint(element, x, y);
    flushSync(() => controller.activate(store, node.id, offset));
    controller.getEditorRoot()?.focus({ preventScroll: true });
  };

  if (mobile) {
    const depth = node?.depth ?? 0;
    const parent = !title && !!node?.hasChildren;
    return (
      <div
        {...stylex.props(
          stylex.defaultMarker(),
          styles.row,
          styles.rowMobile,
          title && styles.rowTitle,
          selected && styles.blockSelected,
          selected && styles.blockSelectedMobile,
          selected && props.joinsPrevious && styles.joinTop,
          selected && props.joinsNext && styles.joinBottom
        )}
        style={{ paddingInlineStart: indentPx }}
        role="treeitem"
        aria-selected={selected || undefined}
        aria-expanded={node?.hasChildren ? !node.collapsed : undefined}
        data-today-node={node?.id}
        data-today-empty-row={node ? undefined : ''}
        onPointerDown={(event) => {
          if (active || title || !node || selectionMode || !controller) return;
          if (event.pointerType === 'mouse' && event.button !== 0) return;
          const target = event.target as HTMLElement | null;
          if (
            target?.closest('[role="checkbox"], [data-today-mobile-select], [data-today-mention]')
          ) {
            return;
          }
          clearHold();
          const rowEl = event.currentTarget;
          const startX = event.clientX;
          const startY = event.clientY;
          const pointerId = event.pointerId;
          const state: NonNullable<typeof holdRef.current> = {
            timer: setTimeout(() => {
              state.timer = null;
              state.lifted = true;
              suppressNextClickRef.current = true;
              try {
                rowEl.ownerDocument.defaultView?.navigator?.vibrate?.(15);
              } catch {}
            }, 300),
            lifted: false,
            startX,
            startY,
            rowEl,
            pointerId,
          };
          holdRef.current = state;
        }}
        onPointerMove={(event) => {
          const state = holdRef.current;
          if (!state || state.pointerId !== event.pointerId || !node || !controller) return;
          const dist = Math.hypot(event.clientX - state.startX, event.clientY - state.startY);
          if (!state.lifted) {
            if (dist > 10) clearHold();
            return;
          }
          if (dist > 8) {
            const { rowEl, startX, startY } = state;
            clearHold();
            controller.beginTouchNodeDrag(store, node.id, rowEl, {
              clientX: startX,
              clientY: startY,
            });
          }
        }}
        onPointerUp={(event) => {
          const state = holdRef.current;
          if (!state || state.pointerId !== event.pointerId) return;
          const wasLifted = state.lifted;
          const rowEl = state.rowEl;
          clearHold();
          if (wasLifted && node && controller) {
            controller.onNodeMenu?.(store, node.id, rowEl);
          }
        }}
        onPointerCancel={clearHold}
      >
        {!title && depth > 0
          ? Array.from({ length: depth }, (_, level) => (
              <span
                key={level}
                aria-hidden="true"
                {...stylex.props(
                  styles.guideLine,
                  highlightedParentId === node?.parentId &&
                    level === depth - 1 &&
                    styles.guideLineActive
                )}
                style={{ left: todayMobileMarkerX(level) }}
              />
            ))
          : null}

        {title ? null : selectionMode && node ? (
          <button
            type="button"
            {...stylex.props(styles.mobileGutterBtn, depth === 0 && styles.mobileGutterBtnEdge)}
            data-today-mobile-select=""
            aria-label={
              selected
                ? t('today.mobile.deselect', 'Deselect')
                : t('today.mobile.selectBlocks', 'Select')
            }
            onClick={(event) => {
              event.stopPropagation();
              controller?.toggleBlockSelection(store, node.id);
            }}
          >
            {selected ? (
              <CheckCircle2 size={18} {...stylex.props(styles.selectMarkOn)} />
            ) : (
              <Circle size={18} strokeWidth={1.5} {...stylex.props(styles.selectMarkOff)} />
            )}
          </button>
        ) : parent && node ? (
          <button
            type="button"
            {...stylex.props(styles.mobileGutterBtn, depth === 0 && styles.mobileGutterBtnEdge)}
            data-today-mobile-fold=""
            aria-expanded={!node.collapsed}
            aria-label={
              node.collapsed ? t('today.expand', 'Expand') : t('today.collapse', 'Collapse')
            }
            onClick={(event) => {
              event.stopPropagation();
              if (consumeHoldClick()) return;
              store.outline.setCollapsed(node.id, !node.collapsed);
            }}
          >
            <ChevronRight
              size={14}
              strokeWidth={2.25}
              aria-hidden
              {...stylex.props(styles.mobileTreeGlyph, !node.collapsed && styles.foldOpen)}
            />
          </button>
        ) : todoNode ? null : (
          <button
            type="button"
            {...stylex.props(styles.mobileGutterBtn, depth === 0 && styles.mobileGutterBtnEdge)}
            data-today-bullet=""
            aria-label={t('today.zoomIn', 'Zoom in')}
            disabled={!node}
            onClick={(event) => {
              event.stopPropagation();
              if (consumeHoldClick()) return;
              if (node) controller?.onZoom?.(store, node.id);
            }}
          >
            <span
              {...stylex.props(
                styles.dot,
                styles.mobileDot,
                blank && !active && !selected && styles.dotQuiet
              )}
              data-today-dot={blank && !active && !selected ? 'quiet' : undefined}
            />
          </button>
        )}

        {!title && todoNode ? (
          <span
            {...stylex.props(
              styles.mobileGutterBtn,
              styles.mobileTodoSlot,
              !selectionMode && !parent && depth === 0 && styles.mobileGutterBtnEdge
            )}
            role="checkbox"
            aria-checked={done}
            aria-label={t('today.todo.done', 'Done')}
            data-today-mobile-todo-gutter=""
            onClick={(event) => {
              event.stopPropagation();
              if (controller?.readOnly) return;
              controller?.toggleDone(store, todoNode.id);
            }}
          >
            <span {...stylex.props(styles.mobileCheckBox, done && styles.mobileCheckBoxDone)}>
              {done ? <Check size={12} strokeWidth={3} /> : null}
            </span>
          </span>
        ) : null}

        {wrapMobileImage(
          active && controller && !controller.readOnly ? (
            <>
              {block?.kind === 'code' ? (
                <div {...stylex.props(styles.text, styles.mobileText)}>
                  <TodayCodeBlock
                    code={node?.text ?? ''}
                    lang={block.lang}
                    editor={
                      <div
                        key="editor"
                        ref={controller.attachRoot}
                        contentEditable
                        suppressContentEditableWarning
                        spellCheck={false}
                        role="textbox"
                        aria-multiline
                        data-today-code-editor=""
                        {...todayCodeEditorProps()}
                      />
                    }
                  />
                </div>
              ) : (
                <div
                  key="editor"
                  ref={controller.attachRoot}
                  contentEditable
                  suppressContentEditableWarning
                  spellCheck={false}
                  role="textbox"
                  aria-multiline
                  {...stylex.props(
                    styles.text,
                    styles.mobileText,
                    styles.editable,
                    title && styles.mobileHeroText,
                    done && styles.textDone,
                    done && styles.mobileTextDone
                  )}
                />
              )}
              <TodayMentionDecorators controller={controller} />
            </>
          ) : (
            <div
              key="static"
              {...stylex.props(
                styles.text,
                styles.mobileText,
                title && styles.mobileHeroText,
                (!node || !node.text) && styles.placeholder,
                done && styles.textDone,
                done && styles.mobileTextDone
              )}
              onClick={(event) => {
                if (consumeHoldClick()) return;
                if (selectionMode && node) {
                  controller?.toggleBlockSelection(store, node.id);
                  return;
                }
                activateSync(event.currentTarget, event.clientX, event.clientY);
              }}
            >
              {node && block?.kind === 'code' ? (
                <TodayCodeBlock code={node.text} lang={block.lang} />
              ) : node && block?.kind === 'table' ? (
                <TodayTableView text={node.text} />
              ) : node ? (
                <TodayStaticText node={node} />
              ) : (
                t('today.empty', 'Write something…')
              )}
              {!block && node?.text.endsWith('\n') ? '\n' : null}
            </div>
          )
        )}
      </div>
    );
  }

  const editorElement =
    active && controller && !controller.readOnly ? (
      <div
        key="editor"
        ref={controller.attachRoot}
        contentEditable
        suppressContentEditableWarning
        spellCheck={false}
        role="textbox"
        aria-multiline
        data-today-code-editor={block?.kind === 'code' ? '' : undefined}
        {...(block?.kind === 'code'
          ? todayCodeEditorProps()
          : stylex.props(
              styles.text,
              styles.editable,
              title && styles.titleText,
              done && styles.textDone
            ))}
        onPointerDown={(event) => {
          if (event.button === 0 && (event.metaKey || event.ctrlKey)) {
            const href = controller.linkAtPoint(event.clientX, event.clientY);
            if (href) {
              event.preventDefault();
              openTodayLink(href);
            }
            return;
          }
          if (!node || event.button !== 0) return;
          if (event.shiftKey || event.altKey || event.detail > 1) return;
          controller.pointerDownInEditor(store, node.id, event.currentTarget);
        }}
      />
    ) : null;
  const onHandleContextMenu = (event: MouseEvent) => {
    if (!controller?.onNodeMenu || !node) return;
    event.preventDefault();
    controller.onNodeMenu(store, node.id, { x: event.clientX, y: event.clientY });
  };
  return (
    <div
      {...stylex.props(
        stylex.defaultMarker(),
        styles.row,
        title && styles.rowTitle,
        selected && styles.blockSelected,
        selected && props.joinsPrevious && styles.joinTop,
        selected && props.joinsNext && styles.joinBottom
      )}
      style={{
        paddingInlineStart: indentPx,
        paddingInlineEnd: moreAtEnd && !title ? 18 : undefined,
      }}
      role="treeitem"
      aria-selected={selected || undefined}
      aria-expanded={node?.hasChildren ? !node.collapsed : undefined}
      data-today-node={node?.id}
      data-today-empty-row={node ? undefined : ''}
      onPointerDown={(event) => {
        // The gaps between controls are inert: they must not take focus from the editor.
        if (event.target === event.currentTarget) event.preventDefault();
      }}
    >
      {title || !node ? null : (
        <button
          type="button"
          {...stylex.props(styles.more)}
          style={moreAtEnd ? { right: 0 } : { left: node.depth * TODAY_INDENT_PX - 16 }}
          aria-label={t('today.nodeMenu', 'Node actions')}
          aria-haspopup="menu"
          tabIndex={-1}
          data-today-more
          onPointerDown={(event) => event.preventDefault()}
          onClick={(event) => controller?.onNodeMenu?.(store, node.id, event.currentTarget)}
        >
          <MoreHorizontal size={14} strokeWidth={2} />
        </button>
      )}
      {title ? null : (
        <button
          type="button"
          {...stylex.props(
            styles.fold,
            (active || (todoNode?.hasChildren && todoNode.collapsed)) && styles.foldShown,
            !node?.hasChildren && styles.foldHidden
          )}
          aria-label={
            node?.collapsed ? t('today.expand', 'Expand') : t('today.collapse', 'Collapse')
          }
          tabIndex={-1}
          onClick={() => {
            if (!node) return;
            // Folding is not an undo step.
            store.outline.setCollapsed(node.id, !node.collapsed);
          }}
        >
          <ChevronRight
            size={12}
            {...stylex.props(node?.hasChildren && !node.collapsed && styles.foldOpen)}
          />
        </button>
      )}
      {todoNode ? (
        <span
          {...stylex.props(styles.check, !title && styles.handle)}
          role="checkbox"
          aria-checked={done}
          aria-label={t('today.todo.done', 'Done')}
          onPointerDown={(event) => {
            event.preventDefault();
            clearDragClickSuppression();
            if (title || !controller || event.button !== 0) return;
            controller.beginNodeDrag(store, todoNode.id, event.currentTarget, event, {
              onClick: 'none',
              onDragged: suppressTrailingDragClick,
            });
          }}
          onClick={() => {
            if (consumeDragClick()) return;
            if (!controller?.readOnly) controller?.toggleDone(store, todoNode.id);
          }}
          onContextMenu={title ? undefined : onHandleContextMenu}
        >
          <span {...stylex.props(styles.checkBox, done && styles.checkBoxDone)}>
            {done ? <Check size={10} strokeWidth={3.5} /> : null}
          </span>
        </span>
      ) : title ? null : (
        <span
          {...stylex.props(styles.bullet, styles.handle)}
          data-today-bullet
          onPointerDown={(event) => {
            if (!controller || !node || event.button !== 0) return;
            event.preventDefault();
            controller.beginNodeDrag(store, node.id, event.currentTarget, event);
          }}
          onContextMenu={onHandleContextMenu}
        >
          <span {...stylex.props(styles.halo)}>
            <span
              {...stylex.props(
                styles.dot,
                node?.collapsed && styles.dotFolded,
                blank && !active && !selected && styles.dotQuiet
              )}
              data-today-dot={blank && !active && !selected ? 'quiet' : undefined}
            />
          </span>
        </span>
      )}
      <div {...stylex.props(styles.body)}>
        {active && controller && !controller.readOnly ? (
          <>
            {block?.kind === 'code' ? (
              // The static row's box, so focusing moves nothing.
              <div {...stylex.props(styles.text)}>
                <TodayCodeBlock
                  code={node?.text ?? ''}
                  lang={block.lang}
                  onLangChange={onLangChange}
                  editor={editorElement}
                />
              </div>
            ) : (
              editorElement
            )}
            <TodayMentionDecorators controller={controller} />
          </>
        ) : (
          <div
            key="static"
            {...stylex.props(
              styles.text,
              title && styles.titleText,
              (!node || !node.text) && styles.placeholder,
              done && styles.textDone
            )}
            onPointerDown={(event) => {
              if (!controller || event.button !== 0 || event.metaKey || event.ctrlKey) return;
              if (event.altKey) return;
              // A block's controls (copy, "Show all") handle their own presses.
              if (block && (event.target as Element).closest('button')) return;
              // Presses in a block's portaled popups (cell menu, language list) arrive
              // here through the React tree; a table cell edits itself (TodayTableView).
              if (!event.currentTarget.contains(event.target as Node)) return;
              if (tableEditing && (event.target as Element).closest('[data-today-table-cell]')) {
                return;
              }
              event.preventDefault();
              if (!event.shiftKey && todayLinkTarget(event.target)) return;
              if (!node) {
                controller.startPage(store);
                return;
              }
              // In a code block the caret is measured within the code, not its header.
              const code =
                block?.kind === 'code'
                  ? event.currentTarget.querySelector<HTMLElement>('pre')
                  : null;
              controller.pointerDown(store, node.id, code ?? event.currentTarget, event);
            }}
          >
            {node && block?.kind === 'code' ? (
              <TodayCodeBlock code={node.text} lang={block.lang} onLangChange={onLangChange} />
            ) : node && block?.kind === 'table' ? (
              <TodayTableView text={node.text} editing={tableEditing} />
            ) : node ? (
              <TodayStaticText node={node} />
            ) : (
              t('today.empty', 'Write something…')
            )}
            {!block && node?.text.endsWith('\n') ? '\n' : null}
          </div>
        )}
        {imageView}
        {pendingView}
        {embed ? <TodayEmbedView embed={embed} /> : null}
      </div>
    </div>
  );
});

const NO_UPLOADS = () => () => {};
const NO_PENDING: readonly TodayPendingUpload[] = [];

/**
 * The images on their way to `anchor` (a node, or the page end with `null`):
 * subscribed per row, so a progress tick re-renders only the rows it concerns.
 */
function TodayPendingImages(props: { store: TodayPageStore; anchor: TodayNodeId | null }) {
  const controller = useContext(TodayEditorContext);
  const uploads = controller?.uploads;
  const { store, anchor } = props;
  const list = useSyncExternalStore(
    uploads?.subscribe ?? NO_UPLOADS,
    useCallback(
      () => (uploads ? uploads.list(store, anchor) : NO_PENDING),
      [uploads, store, anchor]
    )
  );
  if (!uploads || list.length === 0) return null;
  return (
    <>
      {list.map((upload) => (
        <TodayPendingImageView
          key={upload.id}
          upload={upload}
          onRetry={() => void uploads.retry(upload.id)}
          onRemove={() => uploads.remove(upload.id)}
        />
      ))}
    </>
  );
}

/** A node's text as the editor would show it: text runs and mentions. */
function TodayStaticText(props: { node: TodayNodeView }) {
  const { text, mentions } = props.node;
  if (!text) return '\u200b';
  // Compute links once per row instead of once per text segment between mentions.
  const links = findTodayLinks(text);
  const parts: ReactNode[] = [];
  let cursor = 0;
  const run = (end: number) => (
    <TodayLinkedText text={text.slice(cursor, end)} offset={cursor} full={text} links={links} />
  );
  for (const mention of mentions) {
    if (mention.start > cursor) parts.push(run(mention.start));
    parts.push(
      <TodayMention
        key={mention.start}
        mention={mention}
        gaps={todayMentionGaps(text, mention.start)}
      />
    );
    cursor = mention.start + 1;
  }
  if (cursor < text.length) parts.push(run(text.length));
  return parts.map((part, index) => <Fragment key={index}>{part}</Fragment>);
}

/** Acquire the page while its section is within ~1.5 screens of the viewport. */
function useNearViewportPage(
  ref: React.RefObject<HTMLElement | null>,
  cache: TodayPageStoreCache,
  docId: string,
  eager: boolean
): { store: TodayPageStore | undefined; failed: boolean; retry: () => void } {
  const [near, setNear] = useState(
    () => typeof IntersectionObserver === 'undefined' || Boolean(cache.peek(docId))
  );
  const shouldAcquire = eager || near;
  const [leased, setLeased] = useState<{
    cache: TodayPageStoreCache;
    docId: string;
    store: TodayPageStore;
  } | null>(null);
  const [failedState, setFailedState] = useState<{
    cache: TodayPageStoreCache;
    docId: string;
    attempt: number;
  } | null>(null);
  // Bumped by Retry: a failed open is not cached, so acquiring again starts over.
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const element = ref.current;
    if (eager || !element || typeof IntersectionObserver === 'undefined') return undefined;
    const observer = new IntersectionObserver(
      (entries) => setNear(entries.some((entry) => entry.isIntersecting)),
      { rootMargin: '150% 0px' }
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [eager, ref]);
  useEffect(() => {
    if (!shouldAcquire) {
      setLeased(null);
      return undefined;
    }
    let cancelled = false;
    let held = false;
    setFailedState(null);
    cache.acquire(docId).then(
      (acquired) => {
        if (cancelled) {
          cache.releaseRef(docId);
          return;
        }
        held = true;
        setLeased((prev) =>
          prev?.cache === cache && prev.docId === docId && prev.store === acquired
            ? prev
            : { cache, docId, store: acquired }
        );
      },
      (error: unknown) => {
        console.warn('Today page failed to open', { docId, error });
        if (!cancelled) {
          setLeased(null);
          setFailedState({ cache, docId, attempt });
        }
      }
    );
    return () => {
      cancelled = true;
      setLeased(null);
      if (held) cache.releaseRef(docId);
    };
  }, [attempt, cache, docId, shouldAcquire]);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  const failed =
    shouldAcquire &&
    failedState?.cache === cache &&
    failedState.docId === docId &&
    failedState.attempt === attempt;
  const store =
    !shouldAcquire || failed
      ? undefined
      : leased?.cache === cache && leased.docId === docId
        ? leased.store
        : cache.peek(docId);
  return { store, failed, retry };
}
