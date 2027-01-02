/*
 * Sorbet-aware model submenu body for the desktop Composer run-config menu.
 * Pairs a top search bar with a concentric full-height vendor icon rail on the
 * left and a continuous, scroll-spied chapter list on the right. Hovering the
 * rail smoothly pulls out a frosted glass overlay drawer over the list to
 * reveal each icon's provider name and count; clicking a provider jumps to its
 * chapter and tucks the drawer back away.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { motion, useReducedMotion } from 'framer-motion';
import { Check } from 'lucide-react';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';

import {
  ROUTING_GROUP_VENDOR_KEY,
  groupModelsByVendor,
  inferModelVendor,
  isRoutingGroupModel,
} from '@/components/harness/model-vendor';
import { ModelVendorMark } from '@/components/harness/model-vendor-mark';
import { filterFuzzyOptions } from '@/lib/fuzzy-option-filter';
import { capturePickerSearchSelected } from '@/lib/picker-search-analytics';
import { usePostHog } from '@/lib/posthog-context';
import { withClassName } from '@/lib/stylex';
import { Menu, MenuSearchInput } from '@/ui/menu';
import { composerSurface } from '@/components/shared/composer-surface';

export interface SorbetComposerModelOption {
  value: string;
  label: string;
  description?: string;
  disabled?: boolean;
}

const RAIL_COLLAPSED_WIDTH = 36;
const RAIL_EXPANDED_WIDTH = 166;
const RAIL_ROW_HEIGHT = 30;
const RAIL_ROW_GAP = 2;
const RAIL_ROW_STRIDE = RAIL_ROW_HEIGHT + RAIL_ROW_GAP;
const RAIL_PAD = 4;

const DRAWER_SPRING = { type: 'spring', stiffness: 420, damping: 32, mass: 0.78 } as const;
const THUMB_SPRING = { type: 'spring', stiffness: 480, damping: 36, mass: 0.72 } as const;

const styles = stylex.create({
  root: {
    display: 'flex',
    flexDirection: 'column',
    minWidth: '324px',
    maxWidth: '372px',
    minHeight: 0,
    maxHeight: 'min(24.5rem, var(--available-height, 24.5rem))',
  },
  body: {
    position: 'relative',
    display: 'flex',
    flexDirection: 'row',
    alignItems: 'stretch',
    gap: '6px',
    flexGrow: 1,
    minHeight: 0,
    marginTop: '2px',
  },
  railSlot: {
    width: `${RAIL_COLLAPSED_WIDTH}px`,
    flexShrink: 0,
  },
  railDrawer: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: 0,
    zIndex: 20,
    display: 'flex',
    flexDirection: 'column',
    // Concentric with the popup surface (14px outer radius - 4px inset = 10px).
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: `color-mix(in oklab, ${colors.raisedBackground}, ${colors.label} 4.5%)`,
    boxShadow: `inset 0 0 0 0.5px color-mix(in oklab, ${colors.raisedBackground}, ${colors.label} 8%)`,
    overflow: 'hidden',
    transitionProperty: 'background-color, box-shadow',
    transitionDuration: '180ms',
    transitionTimingFunction: 'cubic-bezier(0.22, 1, 0.36, 1)',
  },
  railDrawerExpanded: {
    backgroundColor: `color-mix(in oklab, ${colors.raisedBackground} 86%, transparent)`,
    backdropFilter: 'blur(18px) saturate(170%)',
    WebkitBackdropFilter: 'blur(18px) saturate(170%)',
    boxShadow: `0 10px 28px rgb(0 0 0 / 0.16), 0 2px 6px rgb(0 0 0 / 0.08), inset 0 0 0 0.5px color-mix(in oklab, ${colors.raisedBackground}, ${colors.label} 14%)`,
  },
  railScroll: {
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    gap: `${RAIL_ROW_GAP}px`,
    height: '100%',
    padding: `${RAIL_PAD}px`,
    overflowY: 'auto',
    overflowX: 'hidden',
    scrollbarWidth: 'none',
    boxSizing: 'border-box',
  },
  railThumb: {
    position: 'absolute',
    top: `${RAIL_PAD}px`,
    left: `${RAIL_PAD}px`,
    right: `${RAIL_PAD}px`,
    height: `${RAIL_ROW_HEIGHT}px`,
    // Concentric inner pill: 10px drawer radius - 4px padding = 6px.
    borderRadius: '6px',
    cornerShape: corner.shape,
    backgroundColor: colors.elevatedBackground,
    boxShadow: `0 1px 3px rgb(0 0 0 / 0.12), inset 0 0 0 0.5px color-mix(in oklab, ${colors.raisedBackground}, ${colors.label} 11%)`,
    pointerEvents: 'none',
    zIndex: 1,
  },
  railHoverPill: {
    position: 'absolute',
    top: `${RAIL_PAD}px`,
    left: `${RAIL_PAD}px`,
    right: `${RAIL_PAD}px`,
    height: `${RAIL_ROW_HEIGHT}px`,
    borderRadius: '6px',
    cornerShape: corner.shape,
    backgroundColor: `color-mix(in oklab, ${colors.raisedBackground}, ${colors.label} 7%)`,
    pointerEvents: 'none',
    zIndex: 0,
  },
  railBtn: {
    position: 'relative',
    zIndex: 2,
    display: 'flex',
    alignItems: 'center',
    width: '100%',
    height: `${RAIL_ROW_HEIGHT}px`,
    flexShrink: 0,
    padding: 0,
    borderWidth: 0,
    borderRadius: '6px',
    cornerShape: corner.shape,
    backgroundColor: 'transparent',
    cursor: 'pointer',
    outline: 'none',
    textAlign: 'left',
    overflow: 'hidden',
  },
  railIconSlot: {
    width: `${RAIL_COLLAPSED_WIDTH - RAIL_PAD * 2}px`,
    height: `${RAIL_ROW_HEIGHT}px`,
    flexShrink: 0,
    display: 'grid',
    placeItems: 'center',
  },
  railGlyph: {
    display: 'grid',
    placeItems: 'center',
    opacity: 0.62,
    transform: 'scale(0.93)',
    transitionProperty: 'opacity, transform',
    transitionDuration: '160ms',
    transitionTimingFunction: 'cubic-bezier(0.22, 1, 0.36, 1)',
  },
  railGlyphHover: {
    opacity: 0.92,
    transform: 'scale(0.98)',
  },
  railGlyphActive: {
    opacity: 1,
    transform: 'scale(1)',
  },
  railMeta: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '6px',
    flexGrow: 1,
    minWidth: 0,
    paddingLeft: '4px',
    paddingRight: '8px',
    pointerEvents: 'none',
  },
  railVendorName: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 500,
    color: colors.secondaryLabel,
    transitionProperty: 'color',
    transitionDuration: '140ms',
  },
  railVendorNameActive: {
    fontWeight: 600,
    color: colors.label,
  },
  railVendorCount: {
    flexShrink: 0,
    fontSize: '11px',
    fontVariantNumeric: 'tabular-nums',
    color: colors.tertiaryLabel,
  },
  listScrim: {
    position: 'absolute',
    inset: 0,
    zIndex: 10,
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundImage: `linear-gradient(to right, color-mix(in oklab, ${colors.raisedBackground} 62%, transparent) 0%, color-mix(in oklab, ${colors.raisedBackground} 34%, transparent) 58%, color-mix(in oklab, ${colors.raisedBackground} 10%, transparent) 100%)`,
    backdropFilter: 'blur(1.5px)',
    WebkitBackdropFilter: 'blur(1.5px)',
    pointerEvents: 'none',
  },
  listWrap: {
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    flexGrow: 1,
    minWidth: 0,
    minHeight: 0,
    overflow: 'hidden',
  },
  listPushLayer: {
    display: 'flex',
    flexDirection: 'column',
    flexGrow: 1,
    minWidth: 0,
    minHeight: 0,
  },
  list: {
    display: 'flex',
    flexDirection: 'column',
    flexGrow: 1,
    minWidth: 0,
    minHeight: 0,
    overflowX: 'hidden',
    overflowY: 'auto',
    scrollbarGutter: 'auto',
    scrollSnapType: 'y proximity',
    scrollPaddingTop: '2px',
    paddingBottom: '10px',
  },
  listMaskedBottom: {
    maskImage: 'linear-gradient(to bottom, #000 calc(100% - 18px), transparent 100%)',
    WebkitMaskImage: 'linear-gradient(to bottom, #000 calc(100% - 18px), transparent 100%)',
  },
  section: {
    scrollSnapAlign: 'start',
    paddingBottom: '6px',
  },
  sectionLast: {
    paddingBottom: 0,
  },
  groupHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[1.5],
    paddingTop: '5px',
    paddingBottom: '3px',
    paddingInline: '8px',
    fontSize: '11px',
    fontWeight: 600,
    letterSpacing: '0.02em',
    color: colors.tertiaryLabel,
    userSelect: 'none',
    transitionProperty: 'color',
    transitionDuration: '160ms',
  },
  groupHeaderActive: {
    color: colors.secondaryLabel,
  },
  groupCount: {
    fontVariantNumeric: 'tabular-nums',
    opacity: 0.72,
  },
  itemEnd: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    flexShrink: 0,
  },
  providerTag: {
    fontSize: '11px',
    lineHeight: 1.2,
    color: colors.tertiaryLabel,
    maxWidth: '92px',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  label: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: text.subheadlineSize,
  },
});

export interface EnrichedSorbetModelOption extends SorbetComposerModelOption {
  providerId: string;
  modelId: string;
  providerLabel?: string;
  vendor?: string;
  brandVendor?: string;
  isRoutingGroup: boolean;
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function splitSorbetSelector(selector: string): { providerId: string; modelId: string } {
  const slash = selector.indexOf('/');
  if (slash <= 0) return { providerId: '', modelId: selector };
  return {
    providerId: decodeSegment(selector.slice(0, slash)),
    modelId: decodeSegment(selector.slice(slash + 1)),
  };
}

export function enrichSorbetComposerModels(
  options: ReadonlyArray<SorbetComposerModelOption>
): EnrichedSorbetModelOption[] {
  const parsed = options.map((opt) => {
    const { providerId, modelId } = splitSorbetSelector(opt.value);
    const providerLabel = opt.description?.trim() || undefined;
    const isMagpie =
      providerId.toLowerCase().includes('magpie') || providerLabel?.toLowerCase() === 'magpie';
    return { opt, providerId, modelId, providerLabel, isMagpie };
  });

  // Track which Magpie providers carry both slash-prefixed relay entries and bare routing groups.
  const magpieWithSlash = new Set<string>();
  for (const entry of parsed) {
    if (entry.isMagpie && entry.modelId.includes('/')) {
      magpieWithSlash.add(entry.providerId || entry.providerLabel || 'magpie');
    }
  }

  return parsed.map(({ opt, providerId, modelId, providerLabel, isMagpie }) => {
    const magpieKey = providerId || providerLabel || 'magpie';
    const hasSlashModels = isMagpie && magpieWithSlash.has(magpieKey);
    const routingGroup = isRoutingGroupModel(
      { modelId, displayName: opt.label },
      { isMagpie, hasSlashModels }
    );
    const brandVendor =
      inferModelVendor({ modelId, displayName: opt.label }) ??
      inferModelVendor({ ownedBy: providerLabel });
    return {
      ...opt,
      providerId,
      modelId,
      providerLabel,
      isRoutingGroup: routingGroup,
      vendor: routingGroup ? ROUTING_GROUP_VENDOR_KEY : brandVendor,
      brandVendor,
    };
  });
}

export interface SorbetComposerModelListProps {
  options: ReadonlyArray<SorbetComposerModelOption>;
  selectedValue: string | null;
  onSelect: (value: string) => void;
  searchPlaceholder: string;
  emptyText: string;
}

export function SorbetComposerModelList({
  options,
  selectedValue,
  onSelect,
  searchPlaceholder,
  emptyText,
}: SorbetComposerModelListProps) {
  const { t } = useTranslation();
  const postHog = usePostHog();
  const reducedMotion = useReducedMotion();
  const [query, setQuery] = useState('');

  const otherLabel = t('harness.endpoint.vendorOther', 'Other');
  const routingGroupLabel = t('harness.endpoint.vendorRoutingGroup', 'Routing groups');

  const enriched = useMemo(() => enrichSorbetComposerModels(options), [options]);

  const distinctProviders = useMemo(() => {
    const set = new Set<string>();
    for (const item of enriched) {
      if (item.providerLabel) set.add(item.providerLabel);
    }
    return set.size;
  }, [enriched]);

  const vendorBuckets = useMemo(
    () => groupModelsByVendor(enriched, otherLabel, routingGroupLabel),
    [enriched, otherLabel, routingGroupLabel]
  );

  const [activeChapterKey, setActiveChapterKey] = useState<string>(
    () => vendorBuckets[0]?.key ?? ''
  );
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const [railExpanded, setRailExpanded] = useState(false);
  const [hasBottomOverflow, setHasBottomOverflow] = useState(false);

  const listRef = useRef<HTMLDivElement | null>(null);
  const sectionRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const railBtnRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const lockSpyUntilRef = useRef<number>(0);
  const leaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retractTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressHoverRef = useRef<boolean>(false);

  useEffect(
    () => () => {
      if (leaveTimerRef.current) clearTimeout(leaveTimerRef.current);
      if (retractTimerRef.current) clearTimeout(retractTimerRef.current);
    },
    []
  );

  // Keep active chapter valid when the options pool changes.
  useEffect(() => {
    if (vendorBuckets.length === 0) return;
    if (!vendorBuckets.some((bucket) => bucket.key === activeChapterKey)) {
      setActiveChapterKey(vendorBuckets[0]!.key);
    }
  }, [activeChapterKey, vendorBuckets]);

  const isSearching = query.trim().length > 0;

  useEffect(() => {
    if (isSearching) {
      setRailExpanded(false);
      setHoveredKey(null);
    }
  }, [isSearching]);

  const filtered = useMemo(
    () =>
      filterFuzzyOptions(enriched, query, (item) => ({
        primary: item.label,
        secondary: [
          item.modelId,
          item.providerLabel,
          item.vendor === ROUTING_GROUP_VENDOR_KEY ? routingGroupLabel : item.vendor,
          item.brandVendor,
        ],
      })),
    [enriched, query, routingGroupLabel]
  );

  const syncScrollIndicators = useCallback(() => {
    const scroller = listRef.current;
    if (!scroller) return;
    const remaining = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    setHasBottomOverflow(remaining > 6);
    if (isSearching || vendorBuckets.length < 2) return;
    if (Date.now() < lockSpyUntilRef.current) return;

    // If scrolled right to the bottom, activate the last visible chapter cleanly.
    if (remaining <= 4 && scroller.scrollTop > 0) {
      const last = vendorBuckets[vendorBuckets.length - 1];
      if (last) setActiveChapterKey(last.key);
      return;
    }

    const scrollerTop = scroller.getBoundingClientRect().top;
    let currentKey = vendorBuckets[0]?.key ?? '';
    for (const bucket of vendorBuckets) {
      const node = sectionRefs.current.get(bucket.key);
      if (!node) continue;
      const offset = node.getBoundingClientRect().top - scrollerTop;
      if (offset <= 22) {
        currentKey = bucket.key;
      } else {
        break;
      }
    }
    if (currentKey) setActiveChapterKey(currentKey);
  }, [isSearching, vendorBuckets]);

  useEffect(() => {
    syncScrollIndicators();
  }, [filtered.length, syncScrollIndicators]);

  // Keep the active rail icon visible if the user has many vendors.
  useEffect(() => {
    const btn = railBtnRefs.current.get(activeChapterKey);
    btn?.scrollIntoView({ block: 'nearest' });
  }, [activeChapterKey]);

  const handleRailEnter = () => {
    if (leaveTimerRef.current) {
      clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = null;
    }
    if (suppressHoverRef.current) return;
    setRailExpanded(true);
  };

  const handleRailLeave = () => {
    suppressHoverRef.current = false;
    setHoveredKey(null);
    if (retractTimerRef.current) {
      clearTimeout(retractTimerRef.current);
      retractTimerRef.current = null;
    }
    leaveTimerRef.current = setTimeout(() => {
      setRailExpanded(false);
    }, 75);
  };

  const jumpToChapter = (key: string) => {
    setActiveChapterKey(key);
    const scroller = listRef.current;
    const target = sectionRefs.current.get(key);
    if (scroller && target) {
      lockSpyUntilRef.current = Date.now() + 420;
      const top = Math.max(0, target.offsetTop - scroller.offsetTop);
      scroller.scrollTo({
        top,
        behavior: reducedMotion ? 'auto' : 'smooth',
      });
    }
    if (railExpanded) {
      suppressHoverRef.current = true;
      if (retractTimerRef.current) clearTimeout(retractTimerRef.current);
      retractTimerRef.current = setTimeout(() => {
        setRailExpanded(false);
        setHoveredKey(null);
      }, 95);
    }
  };

  const handlePick = (item: EnrichedSorbetModelOption) => {
    capturePickerSearchSelected(postHog, {
      picker: 'model',
      term: query,
      rank: filtered.indexOf(item),
      resultCount: filtered.length,
    });
    onSelect(item.value);
  };

  const submitTopMatch = () => {
    const top = filtered.find((item) => !item.disabled);
    if (top) handlePick(top);
  };

  const showSearch = enriched.length >= 5 || vendorBuckets.length >= 2;
  const showVendorRail = !isSearching && vendorBuckets.length >= 2;

  const activeIndex = Math.max(
    0,
    vendorBuckets.findIndex((bucket) => bucket.key === activeChapterKey)
  );
  const hoveredIndex = hoveredKey
    ? vendorBuckets.findIndex((bucket) => bucket.key === hoveredKey)
    : -1;

  const renderItem = (item: EnrichedSorbetModelOption) => {
    const selected = item.value === selectedValue;
    const showProviderTag =
      Boolean(item.providerLabel) &&
      (distinctProviders > 1 ||
        item.isRoutingGroup ||
        item.providerLabel?.toLowerCase() !== item.brandVendor?.toLowerCase());
    return (
      <Menu.Item
        key={item.value}
        disabled={item.disabled}
        role="menuitemradio"
        aria-checked={selected}
        closeOnClick={false}
        onClick={() => handlePick(item)}
        endContent={
          <span {...stylex.props(styles.itemEnd)}>
            {showProviderTag ? (
              <span {...stylex.props(styles.providerTag)} title={item.providerLabel}>
                {item.providerLabel}
              </span>
            ) : null}
            {selected ? (
              <Check {...stylex.props(composerSurface.glyph14)} aria-hidden="true" />
            ) : null}
          </span>
        }
      >
        <span {...stylex.props(styles.label)} title={item.modelId}>
          {item.label}
        </span>
      </Menu.Item>
    );
  };

  return (
    <div {...stylex.props(styles.root)}>
      {showSearch ? (
        <MenuSearchInput
          value={query}
          onValueChange={setQuery}
          placeholder={searchPlaceholder}
          onSubmit={submitTopMatch}
        />
      ) : null}
      <div {...stylex.props(styles.body)}>
        {showVendorRail ? (
          <>
            <div {...stylex.props(styles.railSlot)} aria-hidden="true" />
            <motion.div
              {...stylex.props(styles.listScrim)}
              aria-hidden="true"
              initial={false}
              animate={{ opacity: railExpanded ? 1 : 0 }}
              transition={
                reducedMotion ? { duration: 0 } : { duration: 0.18, ease: [0.22, 1, 0.36, 1] }
              }
            />
            <motion.div
              {...stylex.props(styles.railDrawer, railExpanded && styles.railDrawerExpanded)}
              role="tablist"
              aria-orientation="vertical"
              aria-label={t('harness.endpoint.vendorFilterAria', 'Filter models by vendor')}
              data-testid="sorbet-composer-vendor-rail"
              data-expanded={railExpanded ? 'true' : 'false'}
              initial={false}
              animate={{ width: railExpanded ? RAIL_EXPANDED_WIDTH : RAIL_COLLAPSED_WIDTH }}
              transition={reducedMotion ? { duration: 0 } : DRAWER_SPRING}
              onPointerEnter={handleRailEnter}
              onPointerLeave={handleRailLeave}
              onClick={(event) => event.stopPropagation()}
            >
              <div {...stylex.props(styles.railScroll)}>
                {hoveredIndex >= 0 && hoveredIndex !== activeIndex ? (
                  <motion.span
                    {...stylex.props(styles.railHoverPill)}
                    aria-hidden="true"
                    initial={false}
                    animate={{ y: hoveredIndex * RAIL_ROW_STRIDE, opacity: 1 }}
                    transition={reducedMotion ? { duration: 0 } : THUMB_SPRING}
                  />
                ) : null}
                <motion.span
                  {...stylex.props(styles.railThumb)}
                  aria-hidden="true"
                  initial={false}
                  animate={{ y: activeIndex * RAIL_ROW_STRIDE }}
                  transition={reducedMotion ? { duration: 0 } : THUMB_SPRING}
                />
                {vendorBuckets.map((bucket) => {
                  const active = activeChapterKey === bucket.key;
                  const hovered = hoveredKey === bucket.key;
                  const title = `${bucket.vendor} (${bucket.models.length})`;
                  return (
                    <button
                      key={bucket.key}
                      ref={(node) => {
                        if (node) railBtnRefs.current.set(bucket.key, node);
                        else railBtnRefs.current.delete(bucket.key);
                      }}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      aria-label={title}
                      {...stylex.props(styles.railBtn)}
                      onPointerEnter={() => setHoveredKey(bucket.key)}
                      onFocus={() => setRailExpanded(true)}
                      onClick={() => jumpToChapter(bucket.key)}
                    >
                      <span {...stylex.props(styles.railIconSlot)}>
                        <span
                          {...stylex.props(
                            styles.railGlyph,
                            hovered && styles.railGlyphHover,
                            active && styles.railGlyphActive
                          )}
                        >
                          <ModelVendorMark
                            vendor={bucket.isOther ? undefined : bucket.key}
                            size={18}
                          />
                        </span>
                      </span>
                      <motion.span
                        {...stylex.props(styles.railMeta)}
                        initial={false}
                        animate={{
                          opacity: railExpanded ? 1 : 0,
                          x: railExpanded ? 0 : -6,
                        }}
                        transition={
                          reducedMotion
                            ? { duration: 0 }
                            : {
                                duration: railExpanded ? 0.18 : 0.1,
                                delay: railExpanded ? 0.03 : 0,
                                ease: [0.22, 1, 0.36, 1],
                              }
                        }
                      >
                        <span
                          {...stylex.props(
                            styles.railVendorName,
                            active && styles.railVendorNameActive
                          )}
                        >
                          {bucket.vendor}
                        </span>
                        <span {...stylex.props(styles.railVendorCount)}>
                          {bucket.models.length}
                        </span>
                      </motion.span>
                    </button>
                  );
                })}
              </div>
            </motion.div>
          </>
        ) : null}
        <div {...stylex.props(styles.listWrap)}>
          <motion.div
            {...stylex.props(styles.listPushLayer)}
            initial={false}
            animate={{ x: showVendorRail && railExpanded ? 8 : 0 }}
            transition={reducedMotion ? { duration: 0 } : DRAWER_SPRING}
          >
            <div
              ref={listRef}
              onScroll={syncScrollIndicators}
              {...withClassName(
                stylex.props(styles.list, hasBottomOverflow && styles.listMaskedBottom),
                'scroll-pro scrollbar-pro'
              )}
            >
              {filtered.length === 0 ? (
                <div {...stylex.props(composerSurface.empty)}>{emptyText}</div>
              ) : !isSearching && vendorBuckets.length >= 2 ? (
                vendorBuckets.map((group, index) => {
                  const isActive = activeChapterKey === group.key;
                  return (
                    <div
                      key={group.key}
                      ref={(node) => {
                        if (node) sectionRefs.current.set(group.key, node);
                        else sectionRefs.current.delete(group.key);
                      }}
                      {...stylex.props(
                        styles.section,
                        index === vendorBuckets.length - 1 && styles.sectionLast
                      )}
                    >
                      <div
                        {...stylex.props(styles.groupHeader, isActive && styles.groupHeaderActive)}
                      >
                        <span>{group.vendor}</span>
                        <span {...stylex.props(styles.groupCount)}>{group.models.length}</span>
                      </div>
                      {group.models.map(renderItem)}
                    </div>
                  );
                })
              ) : (
                filtered.map(renderItem)
              )}
            </div>
          </motion.div>
        </div>
      </div>
    </div>
  );
}
