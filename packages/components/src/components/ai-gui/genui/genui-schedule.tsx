/**
 * Consumer & workspace schedule primitives for GenUI:
 * - `ScheduleGrid`: Day/week time-grid calendar distinguishing `confirmed`
 *   events from `proposed` drafts and automatically laying out & flagging
 *   overlapping time conflicts.
 * - `DateRangePicker`: Controlled single-month ISO date range picker with
 *   pure UTC calendar math (immune to local timezone / DST drift) and
 *   optional quick presets.
 */
import * as stylex from '@stylexjs/stylex';
import { Button, Card, Popover } from '@lody/ui';
import { colors, shadow, sheen } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { AlertTriangle, Calendar, ChevronLeft, ChevronRight, Clock, MapPin } from 'lucide-react';
import { useMemo, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { useSafeAreaCollisionPadding } from '@/hooks/use-safe-area-insets';
import type { GenuiProps } from './genui-catalog';
import { type SeriesTone } from './genui-visuals';

const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);
const num = (v: unknown, fallback = 0): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : fallback;
const bool = (v: unknown, fallback = false): boolean => (typeof v === 'boolean' ? v : fallback);

function gridSpanStyle(span: unknown): CSSProperties | undefined {
  if (typeof span === 'number' && Number.isFinite(span) && span > 1) {
    return { '--genui-span': Math.round(span) } as CSSProperties;
  }
  return undefined;
}

export type ScheduleEventStatus = 'confirmed' | 'proposed' | 'conflict' | 'blocked' | 'free';

export interface NormalizedScheduleDay {
  readonly key: string;
  readonly label: string;
  readonly sublabel?: string;
  readonly date?: string;
  readonly today: boolean;
}

export interface NormalizedScheduleEvent {
  readonly id: string;
  readonly dayIndex: number;
  readonly dayKey: string;
  readonly title: string;
  readonly allDay: boolean;
  readonly startMin: number;
  readonly endMin: number;
  readonly startLabel: string;
  readonly endLabel: string;
  readonly status: ScheduleEventStatus;
  readonly conflict: boolean;
  readonly location?: string;
  readonly meta?: string;
  readonly tone: SeriesTone;
}

export interface PositionedScheduleEvent extends NormalizedScheduleEvent {
  readonly lane: number;
  readonly laneCount: number;
}

function normalizeStatus(raw: unknown): ScheduleEventStatus {
  switch (raw) {
    case 'proposed':
    case 'draft':
    case 'tentative':
      return 'proposed';
    case 'conflict':
      return 'conflict';
    case 'blocked':
    case 'busy':
      return 'blocked';
    case 'free':
    case 'available':
      return 'free';
    case 'confirmed':
    default:
      return 'confirmed';
  }
}

function normalizeTone(raw: unknown, status: ScheduleEventStatus): SeriesTone {
  if (status === 'conflict') return 'danger';
  if (status === 'free') return 'success';
  if (status === 'blocked') return 'slate';
  switch (raw) {
    case 'neutral':
    case 'success':
    case 'warning':
    case 'danger':
    case 'accent':
    case 'slate':
    case 'teal':
      return raw;
    default:
      return status === 'proposed' ? 'teal' : 'accent';
  }
}

/**
 * Parse `"09:30"`, `"9:30"`, `"09:30:00"`, `"9am"`, `"2:30pm"`, or decimal hours (`9.5`)
 * into minutes from `00:00` (`0..1440`). Returns `null` when invalid.
 */
export function parseScheduleTimeMinutes(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (raw < 0 || raw > 24) return null;
    return Math.round(raw * 60);
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = /^(\d{1,2})(?::(\d{2}))?(?::\d{2})?\s*(am|pm)?$/i.exec(trimmed);
  if (!match) {
    const asNum = Number(trimmed);
    if (Number.isFinite(asNum) && asNum >= 0 && asNum <= 24) return Math.round(asNum * 60);
    return null;
  }
  let hours = Number(match[1]);
  const minutes = match[2] !== undefined ? Number(match[2]) : 0;
  const meridiem = match[3]?.toLowerCase();
  if (minutes < 0 || minutes >= 60) return null;
  if (meridiem) {
    if (hours < 1 || hours > 12) return null;
    if (meridiem === 'am' && hours === 12) hours = 0;
    else if (meridiem === 'pm' && hours < 12) hours += 12;
  }
  if (hours < 0 || hours > 24 || (hours === 24 && minutes > 0)) return null;
  return hours * 60 + minutes;
}

export function formatMinutesLabel(totalMinutes: number): string {
  const clamped = Math.max(0, Math.min(1440, Math.round(totalMinutes)));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function normalizeScheduleDays(
  rawDays: unknown,
  rawEvents: unknown
): NormalizedScheduleDay[] {
  const out: NormalizedScheduleDay[] = [];
  if (Array.isArray(rawDays)) {
    rawDays.forEach((item, idx) => {
      if (typeof item === 'string' || typeof item === 'number') {
        const label = String(item).trim();
        if (label) out.push({ key: label, label, today: false });
        return;
      }
      if (typeof item === 'object' && item !== null) {
        const obj = item as Record<string, unknown>;
        const date = str(obj.date).trim() || undefined;
        const label = str(obj.label || obj.title || obj.date || obj.key, `Day ${idx + 1}`).trim();
        const key = str(obj.key || obj.date || label, String(idx)).trim();
        const sublabel = str(obj.sublabel || obj.subtitle).trim() || undefined;
        out.push({ key, label, sublabel, date, today: bool(obj.today) });
      }
    });
  }
  if (out.length > 0) return out;

  // Derive sorted or insertion-ordered day columns from events when `days` is omitted.
  const seen = new Map<string, NormalizedScheduleDay>();
  if (Array.isArray(rawEvents)) {
    for (const item of rawEvents) {
      if (typeof item !== 'object' || item === null) continue;
      const obj = item as Record<string, unknown>;
      const dayToken = str(obj.day ?? obj.date).trim();
      if (dayToken && !seen.has(dayToken)) {
        seen.set(dayToken, {
          key: dayToken,
          label: dayToken,
          date: /^\d{4}-\d{2}-\d{2}$/.test(dayToken) ? dayToken : undefined,
          today: false,
        });
      }
    }
  }
  if (seen.size > 0) {
    const derived = [...seen.values()];
    if (derived.every((d) => d.date !== undefined)) {
      derived.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    }
    return derived;
  }
  return [{ key: '0', label: 'Schedule', today: false }];
}

function resolveEventDayIndex(
  rawDay: unknown,
  rawDate: unknown,
  days: readonly NormalizedScheduleDay[]
): number {
  if (typeof rawDay === 'number' && Number.isInteger(rawDay) && rawDay >= 0 && rawDay < days.length) {
    return rawDay;
  }
  const candidates = [str(rawDay).trim(), str(rawDate).trim()].filter(Boolean);
  for (const token of candidates) {
    const exact = days.findIndex(
      (d) => d.key === token || d.date === token || d.label === token || d.sublabel === token
    );
    if (exact !== -1) return exact;
    const lower = token.toLowerCase();
    const ci = days.findIndex(
      (d) =>
        d.key.toLowerCase() === lower ||
        d.label.toLowerCase() === lower ||
        (d.date && d.date.toLowerCase() === lower)
    );
    if (ci !== -1) return ci;
  }
  return 0;
}

/**
 * Connected-cluster lane packing & automatic time-conflict detection for a single day's
 * timed events. Two non-`free` events whose `[startMin, endMin)` intervals intersect
 * are both flagged `conflict: true` when `detectConflicts` is enabled, and packed into
 * side-by-side lanes (`lane` of `laneCount`) so overlapping items never occlude each other.
 */
export function computeScheduleDayLayout(
  events: readonly NormalizedScheduleEvent[],
  options: { detectConflicts?: boolean } = {}
): PositionedScheduleEvent[] {
  const detectConflicts = options.detectConflicts ?? true;
  if (events.length === 0) return [];

  const sorted = [...events].sort((a, b) =>
    a.startMin !== b.startMin ? a.startMin - b.startMin : b.endMin - a.endMin
  );

  const conflictIds = new Set<string>();
  for (let i = 0; i < sorted.length; i += 1) {
    const a = sorted[i];
    if (a.status === 'conflict') conflictIds.add(a.id);
    if (!detectConflicts || a.status === 'free') continue;
    for (let j = i + 1; j < sorted.length; j += 1) {
      const b = sorted[j];
      if (b.startMin >= a.endMin) break;
      if (b.status === 'free') continue;
      conflictIds.add(a.id);
      conflictIds.add(b.id);
    }
  }

  // Partition into connected overlap clusters so lane counts reset once all lanes clear.
  const positioned: PositionedScheduleEvent[] = [];
  let cluster: NormalizedScheduleEvent[] = [];
  let clusterEnd = -1;

  const flushCluster = (items: readonly NormalizedScheduleEvent[]) => {
    if (items.length === 0) return;
    const laneEnds: number[] = [];
    const assignedLanes: number[] = [];
    for (const ev of items) {
      let placedLane = -1;
      for (let l = 0; l < laneEnds.length; l += 1) {
        if (laneEnds[l] <= ev.startMin) {
          placedLane = l;
          laneEnds[l] = ev.endMin;
          break;
        }
      }
      if (placedLane === -1) {
        placedLane = laneEnds.length;
        laneEnds.push(ev.endMin);
      }
      assignedLanes.push(placedLane);
    }
    const laneCount = Math.max(1, laneEnds.length);
    items.forEach((ev, idx) => {
      const isConflict = conflictIds.has(ev.id);
      positioned.push({
        ...ev,
        conflict: isConflict,
        tone: isConflict ? 'danger' : ev.tone,
        lane: assignedLanes[idx],
        laneCount,
      });
    });
  };

  for (const ev of sorted) {
    if (cluster.length > 0 && ev.startMin >= clusterEnd) {
      flushCluster(cluster);
      cluster = [];
      clusterEnd = -1;
    }
    cluster.push(ev);
    clusterEnd = Math.max(clusterEnd, ev.endMin);
  }
  flushCluster(cluster);

  return positioned;
}

/* Pure UTC ISO Date Helpers (`YYYY-MM-DD`) */

export interface IsoDateParts {
  readonly year: number;
  readonly month: number; // 1..12
  readonly day: number; // 1..31
  readonly iso: string;
}

export function daysInUtcMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function formatIsoDateParts(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function parseIsoDateParts(raw: unknown): IsoDateParts | null {
  if (typeof raw !== 'string') return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12) return null;
  const maxDay = daysInUtcMonth(year, month);
  if (day < 1 || day > maxDay) return null;
  return { year, month, day, iso: formatIsoDateParts(year, month, day) };
}

export function diffIsoDaysInclusive(startIso: string, endIso: string): number {
  const a = parseIsoDateParts(startIso);
  const b = parseIsoDateParts(endIso);
  if (!a || !b) return 0;
  const msA = Date.UTC(a.year, a.month - 1, a.day);
  const msB = Date.UTC(b.year, b.month - 1, b.day);
  return Math.floor(Math.abs(msB - msA) / 86_400_000) + 1;
}

export interface CalendarCell {
  readonly iso: string;
  readonly day: number;
  readonly inMonth: boolean;
}

/** Build a 6-row × 7-column Monday-first calendar grid for `(year, month)`. */
export function buildCalendarMonthCells(year: number, month: number): CalendarCell[] {
  const firstDowSun0 = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const leading = (firstDowSun0 + 6) % 7; // Monday = 0 .. Sunday = 6
  const totalInMonth = daysInUtcMonth(year, month);
  const prevYear = month === 1 ? year - 1 : year;
  const prevMonth = month === 1 ? 12 : month - 1;
  const prevTotal = daysInUtcMonth(prevYear, prevMonth);
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;

  const cells: CalendarCell[] = [];
  for (let i = leading - 1; i >= 0; i -= 1) {
    const d = prevTotal - i;
    cells.push({ iso: formatIsoDateParts(prevYear, prevMonth, d), day: d, inMonth: false });
  }
  for (let d = 1; d <= totalInMonth; d += 1) {
    cells.push({ iso: formatIsoDateParts(year, month, d), day: d, inMonth: true });
  }
  const totalCells = cells.length <= 35 ? 35 : 42;
  let nextDay = 1;
  while (cells.length < totalCells) {
    cells.push({
      iso: formatIsoDateParts(nextYear, nextMonth, nextDay),
      day: nextDay,
      inMonth: false,
    });
    nextDay += 1;
  }
  return cells;
}

const DARK_SCOPE =
  ':where(.dark, .dark *, .dark-scope, .dark-scope *):not(:where(.light-scope, .light-scope *))';

const styles = stylex.create({
  gridSpan: {
    gridColumn: {
      default: 'span var(--genui-span, 1)',
      '@container genui-grid (max-width: 420px)': 'span 1',
    },
  },
  cardBody: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
  },
  headerRow: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: space[2],
  },
  headerTitles: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    minWidth: 0,
  },
  title: {
    margin: 0,
    color: colors.label,
    fontSize: text.headlineSize,
    lineHeight: text.headlineLeading,
    fontWeight: 600,
    textWrap: 'balance',
  },
  subtitle: {
    margin: 0,
    color: colors.secondaryLabel,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
  },
  caption: {
    margin: 0,
    color: colors.secondaryLabel,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
  },
  legendGroup: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[2],
  },
  legendChip: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '5px',
    paddingInline: space[2],
    paddingBlock: '2px',
    borderRadius: radius.full,
    cornerShape: corner.round,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 500,
    color: colors.secondaryLabel,
    backgroundColor: `color-mix(in oklab, ${colors.label} 5%, transparent)`,
  },
  legendChipConflict: {
    color: colors.destructive,
    backgroundColor: `color-mix(in oklab, ${colors.destructive} 12%, transparent)`,
  },
  legendSwatchConfirmed: {
    width: '8px',
    height: '8px',
    borderRadius: '2px',
    backgroundColor: colors.accent,
  },
  legendSwatchProposed: {
    width: '8px',
    height: '8px',
    borderRadius: '2px',
    borderWidth: '1.5px',
    borderStyle: 'dashed',
    borderColor: colors.accent,
  },
  scrollViewport: {
    width: '100%',
    overflowX: 'auto',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: colors.elevatedBackground,
  },
  scheduleFrame: {
    display: 'flex',
    flexDirection: 'column',
    width: '100%',
  },
  dayHeaderStrip: {
    display: 'grid',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
    backgroundColor: `color-mix(in oklab, ${colors.label} 3%, transparent)`,
  },
  tzCorner: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    paddingInline: space[2],
    paddingBlock: space[2],
    fontSize: '10px',
    lineHeight: 1.2,
    fontWeight: 600,
    color: colors.secondaryLabel,
    fontVariantNumeric: 'tabular-nums',
    borderInlineEndWidth: '1px',
    borderInlineEndStyle: 'solid',
    borderInlineEndColor: colors.separator,
    textAlign: 'end',
  },
  dayHeaderCell: {
    display: 'flex',
    flexDirection: 'column',
    gap: '1px',
    paddingInline: '10px',
    paddingBlock: space[2],
    minWidth: 0,
    borderInlineEndWidth: '1px',
    borderInlineEndStyle: 'solid',
    borderInlineEndColor: colors.separator,
  },
  dayHeaderCellLast: {
    borderInlineEndWidth: 0,
  },
  dayHeaderToday: {
    backgroundColor: `color-mix(in oklab, ${colors.accent} 7%, transparent)`,
  },
  dayHeaderLabel: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 600,
    color: colors.label,
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
  dayHeaderLabelToday: {
    color: colors.accent,
  },
  dayHeaderSub: {
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.secondaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  allDayStrip: {
    display: 'grid',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
    backgroundColor: `color-mix(in oklab, ${colors.label} 2%, transparent)`,
  },
  allDayLabel: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    paddingInline: space[2],
    paddingBlock: space[1.5],
    fontSize: '10px',
    fontWeight: 500,
    color: colors.secondaryLabel,
    borderInlineEndWidth: '1px',
    borderInlineEndStyle: 'solid',
    borderInlineEndColor: colors.separator,
  },
  allDayCell: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
    padding: space[1.5],
    minWidth: 0,
    borderInlineEndWidth: '1px',
    borderInlineEndStyle: 'solid',
    borderInlineEndColor: colors.separator,
  },
  bodyGrid: {
    display: 'grid',
    position: 'relative',
  },
  timeAxisCol: {
    position: 'relative',
    borderInlineEndWidth: '1px',
    borderInlineEndStyle: 'solid',
    borderInlineEndColor: colors.separator,
    userSelect: 'none',
  },
  timeTickLabel: {
    position: 'absolute',
    insetInlineEnd: '6px',
    transform: 'translateY(-50%)',
    fontSize: '10px',
    lineHeight: 1,
    color: colors.secondaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  dayTrackCol: {
    position: 'relative',
    minWidth: 0,
    borderInlineEndWidth: '1px',
    borderInlineEndStyle: 'solid',
    borderInlineEndColor: colors.separator,
  },
  hourLine: {
    position: 'absolute',
    insetInline: 0,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: `color-mix(in oklab, ${colors.separator} 80%, transparent)`,
    pointerEvents: 'none',
  },
  halfHourLine: {
    position: 'absolute',
    insetInline: 0,
    borderTopWidth: '1px',
    borderTopStyle: 'dashed',
    borderTopColor: `color-mix(in oklab, ${colors.separator} 42%, transparent)`,
    pointerEvents: 'none',
  },
  nowLine: {
    position: 'absolute',
    insetInline: 0,
    height: '2px',
    backgroundColor: colors.destructive,
    zIndex: 4,
    pointerEvents: 'none',
  },
  nowDot: {
    position: 'absolute',
    insetInlineStart: '-4px',
    top: '-3px',
    width: '8px',
    height: '8px',
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: colors.destructive,
  },
  eventBlock: {
    boxSizing: 'border-box',
    position: 'absolute',
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    paddingInline: '7px',
    paddingBlock: '4px',
    borderRadius: radius.small,
    cornerShape: corner.shape,
    overflow: 'hidden',
    textAlign: 'start',
    zIndex: 2,
    minWidth: 0,
  },
  allDayChip: {
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[1.5],
    paddingInline: '7px',
    paddingBlock: '3px',
    borderRadius: radius.small,
    cornerShape: corner.shape,
    textAlign: 'start',
    width: '100%',
    minWidth: 0,
  },
  eventButton: {
    cursor: 'pointer',
    fontFamily: 'inherit',
    transitionProperty: 'box-shadow, filter',
    transitionDuration: '120ms',
    ':focus-visible': {
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: colors.accent,
      outlineOffset: '1px',
      zIndex: 5,
    },
  },
  eventSelectedBase: {
    boxShadow: shadow.inkEdge,
    backgroundImage: sheen.ink,
    zIndex: 5,
  },
  selectedAccent: {
    backgroundColor: colors.accent,
    color: colors.onAccent,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.accent,
  },
  selectedProposed: {
    backgroundColor: colors.accent,
    color: colors.onAccent,
    borderWidth: '1.5px',
    borderStyle: 'dashed',
    borderColor: `color-mix(in oklab, ${colors.onAccent} 55%, ${colors.accent})`,
  },
  selectedConflict: {
    backgroundColor: colors.destructive,
    color: colors.onDestructive,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.destructive,
  },
  selectedTeal: {
    backgroundColor: {
      default: 'hsl(171 58% 34%)',
      [DARK_SCOPE]: 'hsl(171 56% 58%)',
    },
    color: {
      default: '#ffffff',
      [DARK_SCOPE]: 'hsl(0 0% 6%)',
    },
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: {
      default: 'hsl(171 58% 30%)',
      [DARK_SCOPE]: 'hsl(171 56% 58%)',
    },
  },
  selectedSuccess: {
    backgroundColor: colors.success,
    color: {
      default: '#ffffff',
      [DARK_SCOPE]: 'hsl(0 0% 6%)',
    },
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.success,
  },
  selectedFree: {
    backgroundColor: colors.success,
    color: {
      default: '#ffffff',
      [DARK_SCOPE]: 'hsl(0 0% 6%)',
    },
    borderWidth: '1.5px',
    borderStyle: 'dashed',
    borderColor: `color-mix(in oklab, currentColor 55%, ${colors.success})`,
  },
  selectedWarning: {
    backgroundColor: colors.warning,
    color: {
      default: '#ffffff',
      [DARK_SCOPE]: 'hsl(0 0% 6%)',
    },
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.warning,
  },
  selectedNeutral: {
    backgroundColor: colors.label,
    color: colors.background,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.label,
  },
  /* Confirmed solid styles per tone */
  confirmedAccent: {
    backgroundColor: `color-mix(in oklab, ${colors.elevatedBackground}, ${colors.accent} 13%)`,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: `color-mix(in oklab, ${colors.accent} 38%, transparent)`,
    borderInlineStartWidth: '3px',
    borderInlineStartColor: colors.accent,
  },
  confirmedTeal: {
    backgroundColor: {
      default: 'hsl(171 58% 39% / 0.12)',
      [DARK_SCOPE]: 'hsl(171 56% 50% / 0.16)',
    },
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: {
      default: 'hsl(171 58% 39% / 0.42)',
      [DARK_SCOPE]: 'hsl(171 56% 50% / 0.45)',
    },
    borderInlineStartWidth: '3px',
    borderInlineStartColor: { default: 'hsl(171 58% 39%)', [DARK_SCOPE]: 'hsl(171 56% 50%)' },
  },
  confirmedSuccess: {
    backgroundColor: `color-mix(in oklab, ${colors.elevatedBackground}, ${colors.success} 13%)`,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: `color-mix(in oklab, ${colors.success} 42%, transparent)`,
    borderInlineStartWidth: '3px',
    borderInlineStartColor: colors.success,
  },
  confirmedWarning: {
    backgroundColor: `color-mix(in oklab, ${colors.elevatedBackground}, ${colors.warning} 14%)`,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: `color-mix(in oklab, ${colors.warning} 48%, transparent)`,
    borderInlineStartWidth: '3px',
    borderInlineStartColor: colors.warning,
  },
  confirmedDanger: {
    backgroundColor: `color-mix(in oklab, ${colors.elevatedBackground}, ${colors.destructive} 13%)`,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: `color-mix(in oklab, ${colors.destructive} 55%, transparent)`,
    borderInlineStartWidth: '3px',
    borderInlineStartColor: colors.destructive,
  },
  confirmedNeutral: {
    backgroundColor: `color-mix(in oklab, ${colors.label} 7%, ${colors.elevatedBackground})`,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderInlineStartWidth: '3px',
    borderInlineStartColor: colors.secondaryLabel,
  },
  /* Proposed / draft dashed styles */
  statusProposed: {
    backgroundColor: `color-mix(in oklab, ${colors.elevatedBackground}, ${colors.accent} 6%)`,
    borderWidth: '1.5px',
    borderStyle: 'dashed',
    borderColor: `color-mix(in oklab, ${colors.accent} 65%, transparent)`,
  },
  statusConflict: {
    backgroundColor: `color-mix(in oklab, ${colors.elevatedBackground}, ${colors.destructive} 12%)`,
    borderWidth: '1.5px',
    borderStyle: 'solid',
    borderColor: colors.destructive,
    borderInlineStartWidth: '3px',
  },
  statusBlocked: {
    backgroundColor: `color-mix(in oklab, ${colors.label} 6%, transparent)`,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
  },
  statusFree: {
    backgroundColor: `color-mix(in oklab, ${colors.success} 7%, transparent)`,
    borderWidth: '1px',
    borderStyle: 'dashed',
    borderColor: `color-mix(in oklab, ${colors.success} 52%, transparent)`,
  },
  eventTopLine: {
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: '4px',
    minWidth: 0,
  },
  eventTopLineStacked: {
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: '3px',
  },
  eventTitle: {
    fontSize: text.captionSize,
    lineHeight: 1.25,
    fontWeight: 600,
    color: colors.label,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    minWidth: 0,
    maxWidth: '100%',
  },
  eventTitleMultiline: {
    whiteSpace: 'normal',
    display: '-webkit-box',
    WebkitLineClamp: 2,
    WebkitBoxOrient: 'vertical',
  },
  eventTitleSelected: {
    color: 'inherit',
  },
  eventBadge: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '2px',
    flexShrink: 0,
    paddingInline: '4px',
    paddingBlock: '1px',
    borderRadius: radius.mini,
    fontSize: '9px',
    lineHeight: 1.1,
    fontWeight: 600,
    letterSpacing: '0.01em',
  },
  eventBadgeProposed: {
    color: colors.accent,
    backgroundColor: `color-mix(in oklab, ${colors.accent} 14%, transparent)`,
  },
  eventBadgeConflict: {
    color: colors.destructive,
    backgroundColor: `color-mix(in oklab, ${colors.destructive} 15%, transparent)`,
  },
  eventBadgeSelected: {
    color: 'inherit',
    backgroundColor: 'color-mix(in oklab, currentColor 18%, transparent)',
  },
  eventTime: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '3px',
    fontSize: '10px',
    lineHeight: 1.2,
    color: colors.secondaryLabel,
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
  },
  eventMeta: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '3px',
    fontSize: '10px',
    lineHeight: 1.2,
    color: colors.secondaryLabel,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  eventSubSelected: {
    color: 'inherit',
    opacity: 0.86,
  },

  /* DateRangePicker styles */
  pickerField: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: space[1.5],
    minWidth: 0,
  },
  pickerFieldLabel: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 500,
    color: colors.secondaryLabel,
    textAlign: 'start',
  },
  pickerTrigger: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '10px',
    width: 'fit-content',
    maxWidth: '100%',
    minHeight: '32px',
    paddingInline: '10px',
    paddingBlock: space[1],
    borderRadius: radius.small,
    cornerShape: corner.shape,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.elevatedBackground,
    color: colors.label,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontFamily: 'inherit',
    fontVariantNumeric: 'tabular-nums',
    cursor: 'pointer',
    ':focus-visible': {
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: colors.accent,
      outlineOffset: '1px',
    },
  },
  pickerTriggerDisabled: {
    opacity: 0.55,
    cursor: 'default',
  },
  pickerTriggerMain: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
    minWidth: 0,
  },
  pickerPlaceholder: {
    color: colors.secondaryLabel,
  },
  pickerSpanPill: {
    paddingInline: '6px',
    paddingBlock: '1px',
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: `color-mix(in oklab, ${colors.accent} 12%, transparent)`,
    color: colors.accent,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 600,
    flexShrink: 0,
  },
  calendarSurface: {
    display: 'flex',
    flexDirection: 'column',
    gap: '10px',
    width: '264px',
    maxWidth: '100%',
  },
  calendarInlineCard: {
    padding: space[3],
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.elevatedBackground,
    width: 'fit-content',
    maxWidth: '100%',
  },
  calendarNavRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
  },
  calendarMonthLabel: {
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 600,
    color: colors.label,
    fontVariantNumeric: 'tabular-nums',
  },
  weekdayGrid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(7, minmax(0, 1fr))',
    textAlign: 'center',
  },
  weekdayCell: {
    fontSize: '10px',
    lineHeight: 1.4,
    fontWeight: 600,
    color: colors.secondaryLabel,
    paddingBlock: '2px',
  },
  daysGrid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(7, minmax(0, 1fr))',
    rowGap: '3px',
  },
  dayButton: {
    position: 'relative',
    boxSizing: 'border-box',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '100%',
    height: '32px',
    padding: 0,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'transparent',
    borderRadius: radius.small,
    cornerShape: corner.shape,
    backgroundColor: 'transparent',
    color: colors.label,
    fontFamily: 'inherit',
    fontSize: text.footnoteSize,
    fontVariantNumeric: 'tabular-nums',
    cursor: 'pointer',
    '@media (hover: hover)': {
      ':hover': {
        backgroundColor: `color-mix(in oklab, ${colors.label} 7%, transparent)`,
      },
    },
    ':focus-visible': {
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: colors.accent,
      outlineOffset: '-2px',
      zIndex: 2,
    },
  },
  dayOutsideMonth: {
    color: `color-mix(in oklab, ${colors.secondaryLabel} 58%, transparent)`,
  },
  dayInRange: {
    borderRadius: 0,
    backgroundColor: `color-mix(in oklab, ${colors.accent} 13%, transparent)`,
    '@media (hover: hover)': {
      ':hover': {
        backgroundColor: `color-mix(in oklab, ${colors.accent} 20%, transparent)`,
      },
    },
  },
  dayRangeStart: {
    borderTopLeftRadius: radius.small,
    borderBottomLeftRadius: radius.small,
    borderTopRightRadius: 0,
    borderBottomRightRadius: 0,
  },
  dayRangeEnd: {
    borderTopRightRadius: radius.small,
    borderBottomRightRadius: radius.small,
    borderTopLeftRadius: 0,
    borderBottomLeftRadius: 0,
  },
  dayRangeSingle: {
    borderRadius: radius.small,
  },
  dayEndpointSelected: {
    backgroundColor: colors.accent,
    color: colors.onAccent,
    fontWeight: 600,
    '@media (hover: hover)': {
      ':hover': {
        backgroundColor: colors.accent,
      },
    },
  },
  dayDisabled: {
    opacity: 0.32,
    cursor: 'default',
    pointerEvents: 'none',
  },
  presetsRow: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: space[1.5],
    paddingTop: space[1.5],
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
  },
  presetChip: {
    paddingInline: space[2],
    paddingBlock: '3px',
    borderRadius: radius.full,
    cornerShape: corner.round,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: 'transparent',
    color: colors.secondaryLabel,
    fontFamily: 'inherit',
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 500,
    cursor: 'pointer',
    '@media (hover: hover)': {
      ':hover': {
        backgroundColor: `color-mix(in oklab, ${colors.label} 6%, transparent)`,
        color: colors.label,
      },
    },
  },
  presetChipActive: {
    borderColor: `color-mix(in oklab, ${colors.accent} 55%, transparent)`,
    backgroundColor: `color-mix(in oklab, ${colors.accent} 11%, transparent)`,
    color: colors.accent,
  },
});

function confirmedStyleForTone(tone: SeriesTone) {
  switch (tone) {
    case 'teal':
      return styles.confirmedTeal;
    case 'success':
      return styles.confirmedSuccess;
    case 'warning':
      return styles.confirmedWarning;
    case 'danger':
      return styles.confirmedDanger;
    case 'neutral':
    case 'slate':
      return styles.confirmedNeutral;
    case 'accent':
    default:
      return styles.confirmedAccent;
  }
}

function eventVisualStyle(
  ev: { status: ScheduleEventStatus; conflict: boolean; tone: SeriesTone },
  selected: boolean
) {
  if (selected) {
    if (ev.conflict || ev.status === 'conflict' || ev.tone === 'danger') {
      return [styles.eventSelectedBase, styles.selectedConflict];
    }
    if (ev.status === 'proposed') {
      return [styles.eventSelectedBase, styles.selectedProposed];
    }
    if (ev.status === 'free') {
      return [styles.eventSelectedBase, styles.selectedFree];
    }
    if (ev.status === 'blocked') {
      return [styles.eventSelectedBase, styles.selectedNeutral];
    }
    switch (ev.tone) {
      case 'teal':
        return [styles.eventSelectedBase, styles.selectedTeal];
      case 'success':
        return [styles.eventSelectedBase, styles.selectedSuccess];
      case 'warning':
        return [styles.eventSelectedBase, styles.selectedWarning];
      case 'neutral':
      case 'slate':
        return [styles.eventSelectedBase, styles.selectedNeutral];
      case 'accent':
      default:
        return [styles.eventSelectedBase, styles.selectedAccent];
    }
  }
  if (ev.conflict || ev.status === 'conflict') return styles.statusConflict;
  if (ev.status === 'proposed') return styles.statusProposed;
  if (ev.status === 'blocked') return styles.statusBlocked;
  if (ev.status === 'free') return styles.statusFree;
  return confirmedStyleForTone(ev.tone);
}

export function GenuiScheduleGrid(props: GenuiProps) {
  const {
    title,
    subtitle,
    caption,
    timeZone,
    days: rawDays,
    events: rawEvents,
    startHour: rawStartHour,
    endHour: rawEndHour,
    hourHeight: rawHourHeight,
    now: rawNow,
    detectConflicts,
    selectedId,
    onSelect,
    span,
  } = props;
  const { t } = useTranslation();
  const spanStyle = gridSpanStyle(span);
  const titleText = str(title).trim();
  const subtitleText = str(subtitle).trim();
  const captionText = str(caption).trim();
  const tzText = str(timeZone).trim();
  const hourHeight = Math.max(36, Math.min(96, Math.round(num(rawHourHeight, 48))));
  const shouldDetectConflicts = detectConflicts !== false;
  const selectHandler =
    typeof onSelect === 'function' ? (onSelect as (payload: unknown) => void) : null;
  const activeId = str(selectedId).trim();

  const days = useMemo(() => normalizeScheduleDays(rawDays, rawEvents), [rawDays, rawEvents]);

  const { allDayByDay, timedByDay, startMinBound, endMinBound, totalConflicts, hasProposed } =
    useMemo(() => {
      const perDayAllDay: NormalizedScheduleEvent[][] = days.map(() => []);
      const perDayRawTimed: NormalizedScheduleEvent[][] = days.map(() => []);
      let earliest = Infinity;
      let latest = -Infinity;

      if (Array.isArray(rawEvents)) {
        rawEvents.forEach((item, idx) => {
          if (typeof item !== 'object' || item === null) return;
          const obj = item as Record<string, unknown>;
          const evTitle = str(obj.title || obj.label, `Event ${idx + 1}`).trim();
          const dayIdx = resolveEventDayIndex(obj.day, obj.date, days);
          const status = normalizeStatus(obj.status);
          const tone = normalizeTone(obj.tone, status);
          const id = str(obj.id, `ev-${idx}`).trim();
          const location = str(obj.location).trim() || undefined;
          const meta = str(obj.meta || obj.note).trim() || undefined;
          const sMin = parseScheduleTimeMinutes(obj.start);
          const eMin = parseScheduleTimeMinutes(obj.end);
          const isAllDay = bool(obj.allDay) || sMin === null;

          if (isAllDay) {
            perDayAllDay[dayIdx].push({
              id,
              dayIndex: dayIdx,
              dayKey: days[dayIdx].key,
              title: evTitle,
              allDay: true,
              startMin: 0,
              endMin: 1440,
              startLabel: '',
              endLabel: '',
              status,
              conflict: status === 'conflict',
              location,
              meta,
              tone,
            });
            return;
          }

          const resolvedEnd = eMin !== null && eMin > sMin ? eMin : Math.min(1440, sMin + 60);
          earliest = Math.min(earliest, sMin);
          latest = Math.max(latest, resolvedEnd);
          perDayRawTimed[dayIdx].push({
            id,
            dayIndex: dayIdx,
            dayKey: days[dayIdx].key,
            title: evTitle,
            allDay: false,
            startMin: sMin,
            endMin: resolvedEnd,
            startLabel: formatMinutesLabel(sMin),
            endLabel: formatMinutesLabel(resolvedEnd),
            status,
            conflict: status === 'conflict',
            location,
            meta,
            tone,
          });
        });
      }

      const explicitStart =
        typeof rawStartHour === 'number' && Number.isFinite(rawStartHour)
          ? Math.max(0, Math.min(23, Math.floor(rawStartHour))) * 60
          : null;
      const explicitEnd =
        typeof rawEndHour === 'number' && Number.isFinite(rawEndHour)
          ? Math.max(1, Math.min(24, Math.ceil(rawEndHour))) * 60
          : null;

      let minBound =
        explicitStart ?? (Number.isFinite(earliest) ? Math.floor(earliest / 60) * 60 : 8 * 60);
      let maxBound =
        explicitEnd ?? (Number.isFinite(latest) ? Math.ceil(latest / 60) * 60 : 18 * 60);
      if (Number.isFinite(earliest)) minBound = Math.min(minBound, Math.floor(earliest / 60) * 60);
      if (Number.isFinite(latest)) maxBound = Math.max(maxBound, Math.ceil(latest / 60) * 60);
      if (maxBound <= minBound) maxBound = Math.min(1440, minBound + 60);

      let conflicts = 0;
      let proposedSeen = false;
      const laidOut = perDayRawTimed.map((list) => {
        const res = computeScheduleDayLayout(list, { detectConflicts: shouldDetectConflicts });
        for (const ev of res) {
          if (ev.conflict) conflicts += 1;
          if (ev.status === 'proposed') proposedSeen = true;
        }
        return res;
      });
      for (const list of perDayAllDay) {
        for (const ev of list) {
          if (ev.conflict) conflicts += 1;
          if (ev.status === 'proposed') proposedSeen = true;
        }
      }

      return {
        allDayByDay: perDayAllDay,
        timedByDay: laidOut,
        startMinBound: minBound,
        endMinBound: maxBound,
        totalConflicts: conflicts,
        hasProposed: proposedSeen,
      };
    }, [days, rawEndHour, rawEvents, rawStartHour, shouldDetectConflicts]);

  const nowMarker = useMemo(() => {
    if (!rawNow) return null;
    if (typeof rawNow === 'string' || typeof rawNow === 'number') {
      const m = parseScheduleTimeMinutes(rawNow);
      return m !== null ? { minutes: m, dayIndex: null as number | null } : null;
    }
    if (typeof rawNow === 'object') {
      const obj = rawNow as Record<string, unknown>;
      const m = parseScheduleTimeMinutes(obj.time);
      if (m === null) return null;
      const dIdx =
        obj.day !== undefined || obj.date !== undefined
          ? resolveEventDayIndex(obj.day, obj.date, days)
          : null;
      return { minutes: m, dayIndex: dIdx };
    }
    return null;
  }, [days, rawNow]);

  const totalHours = Math.max(1, (endMinBound - startMinBound) / 60);
  const trackHeightPx = Math.round(totalHours * hourHeight);
  const hourTicks = Array.from({ length: Math.floor(totalHours) + 1 }, (_, i) => startMinBound + i * 60);
  const hasAllDay = allDayByDay.some((list) => list.length > 0);
  const gridColsCss = `56px repeat(${days.length}, minmax(${days.length >= 3 ? '132px' : '0'}, 1fr))`;

  const emitSelect = (ev: NormalizedScheduleEvent) => {
    if (!selectHandler) return;
    selectHandler({
      id: ev.id,
      title: ev.title,
      day: ev.dayKey,
      ...(ev.allDay ? { allDay: true } : { start: ev.startLabel, end: ev.endLabel }),
      status: ev.conflict ? 'conflict' : ev.status,
    });
  };

  const showHeader = Boolean(titleText || subtitleText || hasProposed || totalConflicts > 0);

  return (
    <Card.Root
      data-genui-schedule-grid=""
      xstyle={[styles.cardBody, spanStyle && styles.gridSpan]}
      style={spanStyle}
    >
      {showHeader ? (
        <div {...stylex.props(styles.headerRow)}>
          {titleText || subtitleText ? (
            <div {...stylex.props(styles.headerTitles)}>
              {titleText ? <h4 {...stylex.props(styles.title)}>{titleText}</h4> : null}
              {subtitleText ? <p {...stylex.props(styles.subtitle)}>{subtitleText}</p> : null}
            </div>
          ) : null}
          {hasProposed || totalConflicts > 0 ? (
            <div {...stylex.props(styles.legendGroup)}>
              <span {...stylex.props(styles.legendChip)}>
                <span aria-hidden="true" {...stylex.props(styles.legendSwatchConfirmed)} />
                <span>{t('sessions.genui.scheduleConfirmed', 'Confirmed')}</span>
              </span>
              {hasProposed ? (
                <span {...stylex.props(styles.legendChip)}>
                  <span aria-hidden="true" {...stylex.props(styles.legendSwatchProposed)} />
                  <span>{t('sessions.genui.scheduleProposed', 'Proposed')}</span>
                </span>
              ) : null}
              {totalConflicts > 0 ? (
                <span
                  data-genui-schedule-conflicts={totalConflicts}
                  {...stylex.props(styles.legendChip, styles.legendChipConflict)}
                >
                  <AlertTriangle size={11} aria-hidden="true" />
                  <span>
                    {t('sessions.genui.scheduleConflicts', '{{count}} conflicting', {
                      count: totalConflicts,
                    })}
                  </span>
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      <div
        role="region"
        aria-label={titleText || t('sessions.genui.schedule', 'Schedule')}
        tabIndex={days.length >= 3 ? 0 : undefined}
        {...stylex.props(styles.scrollViewport)}
      >
        <div {...stylex.props(styles.scheduleFrame)}>
          {/* Day Headers */}
          <div {...stylex.props(styles.dayHeaderStrip)} style={{ gridTemplateColumns: gridColsCss }}>
            <div {...stylex.props(styles.tzCorner)}>{tzText || ''}</div>
            {days.map((day, idx) => (
              <div
                key={day.key}
                {...stylex.props(
                  styles.dayHeaderCell,
                  day.today && styles.dayHeaderToday,
                  idx === days.length - 1 && styles.dayHeaderCellLast
                )}
              >
                <span
                  {...stylex.props(styles.dayHeaderLabel, day.today && styles.dayHeaderLabelToday)}
                >
                  {day.label}
                </span>
                {day.sublabel ? (
                  <span {...stylex.props(styles.dayHeaderSub)}>{day.sublabel}</span>
                ) : null}
              </div>
            ))}
          </div>

          {/* All-day Strip */}
          {hasAllDay ? (
            <div {...stylex.props(styles.allDayStrip)} style={{ gridTemplateColumns: gridColsCss }}>
              <div {...stylex.props(styles.allDayLabel)}>
                {t('sessions.genui.allDay', 'All day')}
              </div>
              {allDayByDay.map((list, idx) => (
                <div
                  key={days[idx].key}
                  {...stylex.props(
                    styles.allDayCell,
                    idx === days.length - 1 && styles.dayHeaderCellLast
                  )}
                >
                  {list.map((ev) => {
                    const selected = activeId !== '' && activeId === ev.id;
                    const badgeNode = ev.conflict ? (
                      <span
                        {...stylex.props(
                          styles.eventBadge,
                          selected ? styles.eventBadgeSelected : styles.eventBadgeConflict
                        )}
                      >
                        <AlertTriangle size={9} aria-hidden="true" />
                        <span>{t('sessions.genui.scheduleConflictBadge', 'Conflict')}</span>
                      </span>
                    ) : ev.status === 'proposed' ? (
                      <span
                        {...stylex.props(
                          styles.eventBadge,
                          selected ? styles.eventBadgeSelected : styles.eventBadgeProposed
                        )}
                      >
                        {t('sessions.genui.scheduleProposed', 'Proposed')}
                      </span>
                    ) : null;
                    const chipProps = stylex.props(
                      styles.allDayChip,
                      eventVisualStyle(ev, selected),
                      selectHandler && styles.eventButton
                    );
                    const titleNode = (
                      <span
                        {...stylex.props(styles.eventTitle, selected && styles.eventTitleSelected)}
                      >
                        {ev.title}
                      </span>
                    );
                    return selectHandler ? (
                      <button
                        key={ev.id}
                        type="button"
                        data-genui-schedule-event={ev.id}
                        data-genui-schedule-status={ev.conflict ? 'conflict' : ev.status}
                        {...chipProps}
                        onClick={() => emitSelect(ev)}
                      >
                        {titleNode}
                        {badgeNode}
                      </button>
                    ) : (
                      <div
                        key={ev.id}
                        data-genui-schedule-event={ev.id}
                        data-genui-schedule-status={ev.conflict ? 'conflict' : ev.status}
                        {...chipProps}
                      >
                        {titleNode}
                        {badgeNode}
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>
          ) : null}

          {/* Timed Grid Body */}
          <div {...stylex.props(styles.bodyGrid)} style={{ gridTemplateColumns: gridColsCss }}>
            <div {...stylex.props(styles.timeAxisCol)} style={{ height: trackHeightPx }}>
              {hourTicks.map((m, idx) => {
                if (idx === 0 || idx === hourTicks.length - 1) return null;
                const topPx = ((m - startMinBound) / 60) * hourHeight;
                return (
                  <span
                    key={m}
                    {...stylex.props(styles.timeTickLabel)}
                    style={{ top: `${topPx}px` }}
                  >
                    {formatMinutesLabel(m)}
                  </span>
                );
              })}
            </div>

            {timedByDay.map((dayEvents, dayIdx) => {
              const showNowHere =
                nowMarker !== null &&
                nowMarker.minutes >= startMinBound &&
                nowMarker.minutes <= endMinBound &&
                (nowMarker.dayIndex === null || nowMarker.dayIndex === dayIdx);
              const nowTopPx =
                nowMarker !== null ? ((nowMarker.minutes - startMinBound) / 60) * hourHeight : 0;

              return (
                <div
                  key={days[dayIdx].key}
                  {...stylex.props(
                    styles.dayTrackCol,
                    dayIdx === days.length - 1 && styles.dayHeaderCellLast
                  )}
                  style={{ height: trackHeightPx }}
                >
                  {hourTicks.slice(0, -1).map((m, idx) => {
                    const topPx = ((m - startMinBound) / 60) * hourHeight;
                    return (
                      <div key={m}>
                        {idx > 0 ? (
                          <div {...stylex.props(styles.hourLine)} style={{ top: `${topPx}px` }} />
                        ) : null}
                        <div
                          {...stylex.props(styles.halfHourLine)}
                          style={{ top: `${topPx + hourHeight / 2}px` }}
                        />
                      </div>
                    );
                  })}

                  {showNowHere ? (
                    <div {...stylex.props(styles.nowLine)} style={{ top: `${nowTopPx}px` }}>
                      <span aria-hidden="true" {...stylex.props(styles.nowDot)} />
                    </div>
                  ) : null}

                  {dayEvents.map((ev) => {
                    const topPx = Math.max(0, ((ev.startMin - startMinBound) / 60) * hourHeight + 1);
                    const rawHeight = ((ev.endMin - ev.startMin) / 60) * hourHeight - 2;
                    const heightPx = Math.max(22, rawHeight);
                    const widthPct = 100 / ev.laneCount;
                    const leftPct = ev.lane * widthPct;
                    const selected = activeId !== '' && activeId === ev.id;
                    const compact = heightPx < 40;
                    const stackHeader = ev.laneCount > 1 && Boolean(ev.conflict || ev.status === 'proposed') && heightPx >= 56;
                    const allowMultilineTitle = heightPx >= 52;
                    const posStyle: CSSProperties = {
                      top: `${topPx}px`,
                      height: `${heightPx}px`,
                      insetInlineStart: `calc(${leftPct}% + 2px)`,
                      width: `calc(${widthPct}% - 4px)`,
                    };
                    const statusBadge = ev.conflict ? (
                      <span
                        {...stylex.props(
                          styles.eventBadge,
                          selected ? styles.eventBadgeSelected : styles.eventBadgeConflict
                        )}
                      >
                        <AlertTriangle size={9} aria-hidden="true" />
                        <span>{t('sessions.genui.scheduleConflictBadge', 'Conflict')}</span>
                      </span>
                    ) : ev.status === 'proposed' ? (
                      <span
                        {...stylex.props(
                          styles.eventBadge,
                          selected ? styles.eventBadgeSelected : styles.eventBadgeProposed
                        )}
                      >
                        {t('sessions.genui.scheduleProposed', 'Proposed')}
                      </span>
                    ) : null;

                    const inner = (
                      <>
                        <div
                          {...stylex.props(
                            styles.eventTopLine,
                            stackHeader && styles.eventTopLineStacked
                          )}
                        >
                          {stackHeader ? statusBadge : null}
                          <span
                            {...stylex.props(
                              styles.eventTitle,
                              allowMultilineTitle && styles.eventTitleMultiline,
                              selected && styles.eventTitleSelected
                            )}
                          >
                            {ev.title}
                          </span>
                          {!stackHeader ? statusBadge : null}
                        </div>
                        {!compact ? (
                          <span
                            {...stylex.props(
                              styles.eventTime,
                              selected && styles.eventSubSelected
                            )}
                          >
                            <Clock size={9} aria-hidden="true" />
                            <span>
                              {ev.startLabel}–{ev.endLabel}
                            </span>
                          </span>
                        ) : null}
                        {heightPx >= 56 && (ev.location || ev.meta) ? (
                          <span
                            {...stylex.props(
                              styles.eventMeta,
                              selected && styles.eventSubSelected
                            )}
                          >
                            {ev.location ? <MapPin size={9} aria-hidden="true" /> : null}
                            <span>{[ev.location, ev.meta].filter(Boolean).join(' · ')}</span>
                          </span>
                        ) : null}
                      </>
                    );

                    const blockSx = stylex.props(
                      styles.eventBlock,
                      eventVisualStyle(ev, selected),
                      selectHandler && styles.eventButton
                    );

                    return selectHandler ? (
                      <button
                        key={ev.id}
                        type="button"
                        data-genui-schedule-event={ev.id}
                        data-genui-schedule-status={ev.conflict ? 'conflict' : ev.status}
                        title={`${ev.title} (${ev.startLabel}–${ev.endLabel})`}
                        {...blockSx}
                        style={posStyle}
                        onClick={() => emitSelect(ev)}
                      >
                        {inner}
                      </button>
                    ) : (
                      <div
                        key={ev.id}
                        data-genui-schedule-event={ev.id}
                        data-genui-schedule-status={ev.conflict ? 'conflict' : ev.status}
                        title={`${ev.title} (${ev.startLabel}–${ev.endLabel})`}
                        {...blockSx}
                        style={posStyle}
                      >
                        {inner}
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {captionText ? <p {...stylex.props(styles.caption)}>{captionText}</p> : null}
    </Card.Root>
  );
}

/* DateRangePicker */

interface NormalizedPreset {
  readonly label: string;
  readonly start: string;
  readonly end: string;
}

function parseYearMonth(raw: unknown): { year: number; month: number } | null {
  if (typeof raw !== 'string') return null;
  const m = /^(\d{4})-(\d{2})/.exec(raw.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  return month >= 1 && month <= 12 ? { year, month } : null;
}

export function GenuiDateRangePicker(props: GenuiProps) {
  const {
    start: rawStart,
    end: rawEnd,
    value: rawValue,
    onChange,
    onValueChange,
    min: rawMin,
    max: rawMax,
    label,
    placeholder,
    presets: rawPresets,
    defaultMonth,
    inline,
    disabled,
    span,
  } = props;
  const { t, i18n } = useTranslation();
  const collisionPadding = useSafeAreaCollisionPadding();
  const spanStyle = gridSpanStyle(span);
  const isDisabled = bool(disabled);
  const isInline = bool(inline);
  const labelText = str(label).trim();
  const handler =
    typeof onChange === 'function'
      ? (onChange as (next: { start: string; end: string; days: number }) => void)
      : typeof onValueChange === 'function'
        ? (onValueChange as (next: { start: string; end: string; days: number }) => void)
        : null;

  const parsedStart = parseIsoDateParts(rawStart ?? rawValue);
  const parsedEnd = parseIsoDateParts(rawEnd ?? rawStart ?? rawValue);
  const startIso =
    parsedStart && parsedEnd
      ? parsedStart.iso <= parsedEnd.iso
        ? parsedStart.iso
        : parsedEnd.iso
      : (parsedStart?.iso ?? '');
  const endIso =
    parsedStart && parsedEnd
      ? parsedStart.iso <= parsedEnd.iso
        ? parsedEnd.iso
        : parsedStart.iso
      : (parsedEnd?.iso ?? startIso);

  const minIso = parseIsoDateParts(rawMin)?.iso ?? '';
  const maxIso = parseIsoDateParts(rawMax)?.iso ?? '';

  const initialYm = useMemo(() => {
    const fromDefault = parseYearMonth(defaultMonth);
    if (fromDefault) return fromDefault;
    if (parsedStart) return { year: parsedStart.year, month: parsedStart.month };
    const fromMin = parseIsoDateParts(rawMin);
    if (fromMin) return { year: fromMin.year, month: fromMin.month };
    const now = new Date();
    return { year: now.getUTCFullYear(), month: now.getUTCMonth() + 1 };
  }, [defaultMonth, parsedStart, rawMin]);

  const [viewYm, setViewYm] = useState(initialYm);
  const [anchorIso, setAnchorIso] = useState<string | null>(null);
  const [open, setOpen] = useState(false);

  const presets = useMemo<NormalizedPreset[]>(() => {
    if (!Array.isArray(rawPresets)) return [];
    const out: NormalizedPreset[] = [];
    for (const item of rawPresets) {
      if (typeof item !== 'object' || item === null) continue;
      const obj = item as Record<string, unknown>;
      const s = parseIsoDateParts(obj.start)?.iso;
      const e = parseIsoDateParts(obj.end)?.iso;
      const l = str(obj.label).trim();
      if (s && e && l) {
        out.push({ label: l, start: s <= e ? s : e, end: s <= e ? e : s });
      }
    }
    return out;
  }, [rawPresets]);

  const locale = i18n.language || 'en';
  const monthTitle = useMemo(() => {
    try {
      return new Intl.DateTimeFormat(locale, {
        month: 'long',
        year: 'numeric',
        timeZone: 'UTC',
      }).format(new Date(Date.UTC(viewYm.year, viewYm.month - 1, 1)));
    } catch {
      return `${viewYm.year}-${String(viewYm.month).padStart(2, '0')}`;
    }
  }, [locale, viewYm.month, viewYm.year]);

  const weekdayLabels = useMemo(() => {
    try {
      const fmt = new Intl.DateTimeFormat(locale, { weekday: 'narrow', timeZone: 'UTC' });
      // 2027-01-04 is a Monday in UTC
      return Array.from({ length: 7 }, (_, i) => fmt.format(new Date(Date.UTC(2027, 0, 4 + i))));
    } catch {
      return ['M', 'T', 'W', 'T', 'F', 'S', 'S'];
    }
  }, [locale]);

  const cells = useMemo(
    () => buildCalendarMonthCells(viewYm.year, viewYm.month),
    [viewYm.month, viewYm.year]
  );

  const shiftMonth = (delta: -1 | 1) => {
    setViewYm((prev) => {
      const nextM = prev.month + delta;
      if (nextM < 1) return { year: prev.year - 1, month: 12 };
      if (nextM > 12) return { year: prev.year + 1, month: 1 };
      return { year: prev.year, month: nextM };
    });
  };

  const commitRange = (nextStart: string, nextEnd: string, closePopover: boolean) => {
    const orderedStart = nextStart <= nextEnd ? nextStart : nextEnd;
    const orderedEnd = nextStart <= nextEnd ? nextEnd : nextStart;
    handler?.({
      start: orderedStart,
      end: orderedEnd,
      days: diffIsoDaysInclusive(orderedStart, orderedEnd),
    });
    if (closePopover && !isInline) setOpen(false);
  };

  const handleDayClick = (iso: string) => {
    if (isDisabled) return;
    if ((minIso && iso < minIso) || (maxIso && iso > maxIso)) return;
    if (anchorIso === null) {
      setAnchorIso(iso);
      commitRange(iso, iso, false);
    } else {
      const first = anchorIso;
      setAnchorIso(null);
      commitRange(first, iso, true);
    }
  };

  const spanDays = startIso && endIso ? diffIsoDaysInclusive(startIso, endIso) : 0;
  const summaryText =
    startIso && endIso
      ? startIso === endIso
        ? startIso
        : `${startIso} → ${endIso}`
      : str(placeholder).trim() || t('sessions.genui.selectDateRange', 'Select dates');

  const calendarBody = (
    <div data-genui-date-range-calendar="" {...stylex.props(styles.calendarSurface)}>
      <div {...stylex.props(styles.calendarNavRow)}>
        <Button
          icon
          size="mini"
          variant="ghost"
          disabled={isDisabled}
          aria-label={t('sessions.genui.previousMonth', 'Previous month')}
          onClick={() => shiftMonth(-1)}
        >
          <ChevronLeft size={14} aria-hidden="true" />
        </Button>
        <span {...stylex.props(styles.calendarMonthLabel)}>{monthTitle}</span>
        <Button
          icon
          size="mini"
          variant="ghost"
          disabled={isDisabled}
          aria-label={t('sessions.genui.nextMonth', 'Next month')}
          onClick={() => shiftMonth(1)}
        >
          <ChevronRight size={14} aria-hidden="true" />
        </Button>
      </div>

      <div {...stylex.props(styles.weekdayGrid)} aria-hidden="true">
        {weekdayLabels.map((w, idx) => (
          <span key={idx} {...stylex.props(styles.weekdayCell)}>
            {w}
          </span>
        ))}
      </div>

      <div role="grid" aria-label={monthTitle} {...stylex.props(styles.daysGrid)}>
        {cells.map((cell) => {
          const outOfBounds =
            Boolean(minIso && cell.iso < minIso) || Boolean(maxIso && cell.iso > maxIso);
          const isStart = Boolean(startIso && cell.iso === startIso);
          const isEnd = Boolean(endIso && cell.iso === endIso);
          const inRange = Boolean(startIso && endIso && cell.iso >= startIso && cell.iso <= endIso);
          const singleDayRange = isStart && isEnd;

          return (
            <button
              key={cell.iso}
              type="button"
              data-genui-date-cell={cell.iso}
              disabled={isDisabled || outOfBounds}
              aria-label={cell.iso}
              aria-pressed={isStart || isEnd}
              {...stylex.props(
                styles.dayButton,
                !cell.inMonth && styles.dayOutsideMonth,
                inRange && styles.dayInRange,
                isStart && !singleDayRange && styles.dayRangeStart,
                isEnd && !singleDayRange && styles.dayRangeEnd,
                singleDayRange && styles.dayRangeSingle,
                (isStart || isEnd) && styles.dayEndpointSelected,
                (isDisabled || outOfBounds) && styles.dayDisabled
              )}
              onClick={() => handleDayClick(cell.iso)}
            >
              {cell.day}
            </button>
          );
        })}
      </div>

      {presets.length > 0 ? (
        <div {...stylex.props(styles.presetsRow)}>
          {presets.map((preset) => {
            const active = startIso === preset.start && endIso === preset.end;
            return (
              <button
                key={`${preset.label}-${preset.start}-${preset.end}`}
                type="button"
                disabled={isDisabled}
                {...stylex.props(styles.presetChip, active && styles.presetChipActive)}
                onClick={() => {
                  setAnchorIso(null);
                  const ym = parseYearMonth(preset.start);
                  if (ym) setViewYm(ym);
                  commitRange(preset.start, preset.end, true);
                }}
              >
                {preset.label}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );

  return (
    <div
      data-genui-date-range-picker=""
      {...stylex.props(styles.pickerField, spanStyle && styles.gridSpan)}
      style={spanStyle}
    >
      {labelText ? <span {...stylex.props(styles.pickerFieldLabel)}>{labelText}</span> : null}
      {isInline ? (
        <div {...stylex.props(styles.calendarInlineCard)}>{calendarBody}</div>
      ) : (
        <Popover.Root
          open={open}
          onOpenChange={(next) => {
            setOpen(next);
            if (!next) setAnchorIso(null);
          }}
        >
          <Popover.Trigger
            disabled={isDisabled}
            render={
              <button
                type="button"
                aria-label={labelText ? `${labelText}: ${summaryText}` : summaryText}
                {...stylex.props(
                  styles.pickerTrigger,
                  isDisabled && styles.pickerTriggerDisabled
                )}
              />
            }
          >
            <span {...stylex.props(styles.pickerTriggerMain)}>
              <Calendar size={14} aria-hidden="true" />
              <span {...stylex.props(!startIso && styles.pickerPlaceholder)}>{summaryText}</span>
            </span>
            {spanDays > 0 ? (
              <span {...stylex.props(styles.pickerSpanPill)}>
                {t('sessions.genui.dayCount', '{{count}}d', { count: spanDays })}
              </span>
            ) : null}
          </Popover.Trigger>
          <Popover.Content side="bottom" align="start" collisionPadding={collisionPadding}>
            {calendarBody}
          </Popover.Content>
        </Popover.Root>
      )}
    </div>
  );
}
