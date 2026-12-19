import {
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Check, Search, UserRound, X } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space } from '@lody/ui/tokens/scales.stylex';
import { Popover } from '@lody/ui/popover';
import { Tooltip } from '@lody/ui/tooltip';
import { UserAvatar } from '@/components/user-avatar';
import { filterFuzzyOptions } from '@/lib/fuzzy-option-filter';
import { isImeComposingNativeKeyboardEvent } from '@/lib/ime';
import { themeColors } from '../style/theme-colors.stylex';
import { themeSpace } from '../style/theme-scale.stylex';
import {
  filterChipStyles,
  filterOptionStyles,
  filterOptionTypography,
  filterTooltipStyles,
} from './sidebar-filter-option-styles';

/** A workspace member the Owner filter can choose. */
export type SidebarFilterMember = {
  userId: string;
  name: string;
  image?: string | null;
  isCurrentUser?: boolean;
};

export type OwnerFilterLabels = {
  owner: string;
  is: string;
  isAnyOf: string;
  searchPlaceholder: string;
  empty: string;
  clear: string;
  you: string;
  tooltipTitle: string;
  tooltipEditHint: string;
  formatTooltipMore: (count: number) => string;
};

export const defaultOwnerFilterLabels: OwnerFilterLabels = {
  owner: 'Owner',
  is: 'is',
  isAnyOf: 'is any of',
  searchPlaceholder: 'Search people…',
  empty: 'No matching people',
  clear: 'Clear owner filter',
  you: 'You',
  tooltipTitle: 'Only showing tasks by owner',
  tooltipEditHint: 'Click to edit filter',
  formatTooltipMore: (count) => `+${count} more`,
};

/** Names shown before the rest fold into "+N". */
const SUMMARY_NAME_LIMIT = 2;

/** Maximum rows listed inside the chip hover tooltip before collapsing into "+N more". */
const TOOLTIP_ITEM_LIMIT = 5;

const styles = stylex.create({
  panel: { display: 'flex', flexDirection: 'column', width: 240 },
  /**
   * The command palette's field, at popover scale: the panel is the field, so
   * the input states no well and no ring, and a hairline parts it from the list.
   */
  field: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    flexShrink: 0,
    height: 36,
    paddingInline: space[3],
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
    cursor: 'text',
  },
  fieldGlyph: { flexShrink: 0, width: 14, height: 14, color: colors.tertiaryLabel },
  fieldInput: {
    flexGrow: 1,
    minWidth: 0,
    height: '100%',
    margin: 0,
    padding: 0,
    borderWidth: 0,
    outlineStyle: 'none',
    boxShadow: 'none',
    backgroundColor: 'transparent',
    color: colors.label,
    fontFamily: 'inherit',
    '::placeholder': { color: colors.tertiaryLabel, opacity: 1 },
  },
  /** Eight rows, then the list scrolls under the fixed search field. */
  list: {
    display: 'flex',
    flexDirection: 'column',
    padding: space[1],
    maxHeight: `calc(${themeSpace[7]} * 8)`,
    overflowX: 'hidden',
    overflowY: 'auto',
  },
  empty: {
    paddingInline: themeSpace[2],
    paddingBlock: themeSpace[1.5],
    color: themeColors.mutedForeground,
  },
  you: { flexShrink: 0, color: themeColors.mutedForeground },
});

/** The chosen people in the list's own order, as names plus how many were folded away. */
export function summarizeOwners(
  members: readonly SidebarFilterMember[],
  selectedMemberIds: readonly string[],
  limit = SUMMARY_NAME_LIMIT
): { names: string[]; extra: number; all: string[] } {
  const byId = new Map(members.map((member) => [member.userId, member.name]));
  const all = selectedMemberIds.map((id) => byId.get(id) ?? id);
  return {
    names: all.slice(0, limit),
    extra: Math.max(0, all.length - limit),
    all,
  };
}

/**
 * You first, then whoever was chosen when the list opened, then everyone else
 * by name. The order is fixed while the list is open so a row never moves out
 * from under the pointer that just ticked it.
 */
function orderOwners(
  members: readonly SidebarFilterMember[],
  chosenAtOpen: readonly string[]
): SidebarFilterMember[] {
  const chosen = new Set(chosenAtOpen);
  const rank = (member: SidebarFilterMember) =>
    member.isCurrentUser ? 0 : chosen.has(member.userId) ? 1 : 2;
  return [...members].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

function OwnerOption({
  member,
  checked,
  youLabel,
  onToggle,
}: {
  member: SidebarFilterMember;
  checked: boolean;
  youLabel: string;
  onToggle: (userId: string) => void;
}) {
  const optionProps = stylex.props(filterOptionStyles.option, filterOptionTypography.option);
  return (
    <button
      type="button"
      role="menuitemcheckbox"
      aria-checked={checked}
      data-sidebar-owner-option={member.userId}
      className={optionProps.className}
      onClick={() => onToggle(member.userId)}
    >
      <UserAvatar
        user={{ id: member.userId, name: member.name, image: member.image }}
        size="mini"
      />
      <span {...stylex.props(filterOptionStyles.optionLabel)}>{member.name}</span>
      {member.isCurrentUser ? <span {...stylex.props(styles.you)}>{youLabel}</span> : null}
      {checked ? (
        <Check {...stylex.props(filterOptionStyles.optionIcon)} aria-hidden="true" />
      ) : (
        <span {...stylex.props(filterOptionStyles.optionSpacer)} aria-hidden="true" />
      )}
    </button>
  );
}

type OwnerFilterPanelProps = {
  members: readonly SidebarFilterMember[];
  /** Who is chosen; for My Tasks, pass only the current user. */
  selectedMemberIds: readonly string[];
  onToggleMember: (userId: string) => void;
  labels: OwnerFilterLabels;
  inputRef: RefObject<HTMLInputElement | null>;
};

function OwnerFilterPanel({
  members,
  selectedMemberIds,
  onToggleMember,
  labels,
  inputRef,
}: OwnerFilterPanelProps) {
  const [query, setQuery] = useState('');
  const [chosenAtOpen] = useState(() => selectedMemberIds);
  const listRef = useRef<HTMLDivElement | null>(null);
  const ordered = useMemo(() => orderOwners(members, chosenAtOpen), [members, chosenAtOpen]);
  const filtered = useMemo(
    () => filterFuzzyOptions(ordered, query, (member) => ({ primary: member.name })),
    [ordered, query]
  );
  const options = () => [
    ...(listRef.current?.querySelectorAll<HTMLElement>('[data-sidebar-owner-option]') ?? []),
  ];

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      // Enter that commits a Chinese/Japanese composition is not a pick.
      if (isImeComposingNativeKeyboardEvent(event.nativeEvent)) return;
      event.preventDefault();
      const top = filtered[0];
      if (top) onToggleMember(top.userId);
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      options()[0]?.focus();
    }
  };
  const handleListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const rows = options();
    const index = rows.indexOf(event.target as HTMLElement);
    if (index < 0) return;
    event.preventDefault();
    if (event.key === 'ArrowUp' && index === 0) inputRef.current?.focus();
    else
      rows[event.key === 'ArrowDown' ? Math.min(index + 1, rows.length - 1) : index - 1]?.focus();
  };

  const selected = new Set(selectedMemberIds);
  return (
    <div {...stylex.props(styles.panel)}>
      <label {...stylex.props(styles.field)}>
        <Search {...stylex.props(styles.fieldGlyph)} strokeWidth={1.75} aria-hidden="true" />
        <input
          ref={inputRef}
          data-sidebar-owner-search=""
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={handleSearchKeyDown}
          placeholder={labels.searchPlaceholder}
          aria-label={labels.searchPlaceholder}
          autoComplete="off"
          spellCheck={false}
          {...stylex.props(styles.fieldInput, filterOptionTypography.option)}
        />
      </label>
      <div
        ref={listRef}
        role="group"
        aria-label={labels.owner}
        onKeyDown={handleListKeyDown}
        className={`${stylex.props(styles.list).className ?? ''} scroll-pro scrollbar-pro`}
      >
        {filtered.length === 0 ? (
          <div {...stylex.props(styles.empty, filterOptionTypography.option)}>{labels.empty}</div>
        ) : (
          filtered.map((member) => (
            <OwnerOption
              key={member.userId}
              member={member}
              checked={selected.has(member.userId)}
              youLabel={labels.you}
              onToggle={onToggleMember}
            />
          ))
        )}
      </div>
    </div>
  );
}

export type OwnerFilterPopoverProps = Omit<OwnerFilterPanelProps, 'inputRef' | 'labels'> & {
  labels?: Partial<OwnerFilterLabels>;
  /** The element that opens the list, passed through Base UI's `render`. */
  trigger: ReactElement;
  tooltip?: ReactNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Open as a submenu does, on hover, as well as on press. */
  openOnHover?: boolean;
  side?: 'top' | 'bottom' | 'left' | 'right';
  align?: 'start' | 'center' | 'end';
};

/** The searchable people list, Linear's Assignee submenu: typing narrows, Enter ticks the top match. */
export function OwnerFilterPopover({
  trigger,
  tooltip,
  open,
  onOpenChange,
  openOnHover = false,
  side = 'right',
  align = 'start',
  labels,
  ...panel
}: OwnerFilterPopoverProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const merged = { ...defaultOwnerFilterLabels, ...labels };
  const popoverTrigger = <Popover.Trigger openOnHover={openOnHover} delay={100} render={trigger} />;
  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      {tooltip ? (
        <Tooltip.Root disabled={open}>
          <Tooltip.Trigger render={popoverTrigger} />
          <Tooltip.Content side="bottom" align="start" xstyle={filterTooltipStyles.content}>
            {tooltip}
          </Tooltip.Content>
        </Tooltip.Root>
      ) : (
        popoverTrigger
      )}
      <Popover.Content
        side={side}
        align={align}
        sideOffset={6}
        padding="none"
        gap="none"
        initialFocus={inputRef}
        xstyle={ownerPopoverStyles.content}
      >
        <OwnerFilterPanel {...panel} labels={merged} inputRef={inputRef} />
      </Popover.Content>
    </Popover.Root>
  );
}

const ownerPopoverStyles = stylex.create({
  /** Edge to edge: the field's hairline spans the panel; the list pads itself. */
  content: { padding: 0, overflow: 'hidden' },
});

export type SidebarOwnerFilterBarProps = {
  members: readonly SidebarFilterMember[];
  selectedMemberIds: readonly string[];
  onToggleMember: (userId: string) => void;
  onClear: () => void;
  labels?: Partial<OwnerFilterLabels>;
  /** Controlled so a keyboard shortcut can open the list from outside. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Compact single-name chip when sharing a row with another active filter chip. */
  compact?: boolean;
  /** Omit the outer row wrapper when placed inside a shared filter row. */
  inline?: boolean;
};

/**
 * The applied owner filter chip kept above the sidebar list while it narrows.
 * Clicking the chip reopens the searchable people list; the cross returns to All Tasks.
 */
export function SidebarOwnerFilterBar({
  members,
  selectedMemberIds,
  onToggleMember,
  onClear,
  labels,
  open: controlledOpen,
  onOpenChange,
  compact = false,
  inline = false,
}: SidebarOwnerFilterBarProps) {
  const merged = { ...defaultOwnerFilterLabels, ...labels };
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = (next: boolean) => {
    setUncontrolledOpen(next);
    onOpenChange?.(next);
  };
  if (selectedMemberIds.length === 0) return null;
  const summary = summarizeOwners(members, selectedMemberIds, compact ? 1 : SUMMARY_NAME_LIMIT);
  const fullSummary = `${merged.owner}: ${summary.all.join(', ')}`;
  const membersById = new Map(members.map((member) => [member.userId, member]));
  const tooltipItems = selectedMemberIds.slice(0, TOOLTIP_ITEM_LIMIT).map((id) => {
    const found = membersById.get(id);
    return found ?? { userId: id, name: id };
  });
  const tooltipOverflow = Math.max(0, selectedMemberIds.length - TOOLTIP_ITEM_LIMIT);
  const tooltipBody = (
    <div {...stylex.props(filterTooltipStyles.body)}>
      <div {...stylex.props(filterTooltipStyles.header)}>
        <span>{merged.tooltipTitle}</span>
        {selectedMemberIds.length > 1 ? (
          <span {...stylex.props(filterTooltipStyles.count)}>{selectedMemberIds.length}</span>
        ) : null}
      </div>
      <div {...stylex.props(filterTooltipStyles.list)}>
        {tooltipItems.map((member) => (
          <div key={member.userId} {...stylex.props(filterTooltipStyles.item)}>
            <UserAvatar
              user={{ id: member.userId, name: member.name, image: member.image }}
              size="mini"
            />
            <span {...stylex.props(filterTooltipStyles.itemName)}>{member.name}</span>
          </div>
        ))}
        {tooltipOverflow > 0 ? (
          <div {...stylex.props(filterTooltipStyles.more)}>
            {merged.formatTooltipMore(tooltipOverflow)}
          </div>
        ) : null}
      </div>
      <div {...stylex.props(filterTooltipStyles.hint)}>{merged.tooltipEditHint}</div>
    </div>
  );
  const chip = (
    <div
      data-sidebar-owner-filter-bar=""
      {...stylex.props(filterChipStyles.chip, compact && filterChipStyles.chipCompact)}
    >
      <OwnerFilterPopover
        members={members}
        selectedMemberIds={selectedMemberIds}
        onToggleMember={onToggleMember}
        labels={labels}
        open={open}
        onOpenChange={setOpen}
        side="right"
        align="start"
        tooltip={tooltipBody}
        trigger={
          <button
            type="button"
            aria-label={fullSummary}
            {...stylex.props(filterChipStyles.trigger)}
          >
            <UserRound
              {...stylex.props(filterChipStyles.icon)}
              strokeWidth={1.85}
              aria-hidden="true"
            />
            <span {...stylex.props(filterChipStyles.names)}>{summary.names.join(', ')}</span>
            {summary.extra > 0 ? (
              <span {...stylex.props(filterChipStyles.extra)}>+{summary.extra}</span>
            ) : null}
          </button>
        }
      />
      <Tooltip.Root>
        <Tooltip.Trigger
          render={
            <button
              type="button"
              aria-label={merged.clear}
              onClick={onClear}
              {...stylex.props(filterChipStyles.clear)}
            >
              <X {...stylex.props(filterChipStyles.clearIcon)} strokeWidth={2} aria-hidden="true" />
            </button>
          }
        />
        <Tooltip.Content side="bottom">{merged.clear}</Tooltip.Content>
      </Tooltip.Root>
    </div>
  );
  if (inline) return chip;
  return (
    <Tooltip.Provider delay={300}>
      <div {...stylex.props(filterChipStyles.row)}>{chip}</div>
    </Tooltip.Provider>
  );
}
