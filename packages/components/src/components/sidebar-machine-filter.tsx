import {
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Check, Monitor, Search, X } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space } from '@lody/ui/tokens/scales.stylex';
import { Popover } from '@lody/ui/popover';
import { Tooltip } from '@lody/ui/tooltip';
import { filterFuzzyOptions } from '@/lib/fuzzy-option-filter';
import { isImeComposingNativeKeyboardEvent } from '@/lib/ime';
import { themeColors } from '../style/theme-colors.stylex';
import { themeRadius, themeSpace } from '../style/theme-scale.stylex';
import {
  filterChipStyles,
  filterOptionStyles,
  filterOptionTypography,
  filterTooltipStyles,
} from './sidebar-filter-option-styles';

/** A workspace machine the Machine filter can choose. */
export type SidebarFilterMachine = {
  machineId: string;
  name: string;
  online: boolean;
  isCurrentMachine?: boolean;
};

export type MachineFilterLabels = {
  machine: string;
  is: string;
  isAnyOf: string;
  searchPlaceholder: string;
  empty: string;
  clear: string;
  offline: string;
  thisDevice: string;
  tooltipTitle: string;
  tooltipEditHint: string;
  formatTooltipMore: (count: number) => string;
};

export const defaultMachineFilterLabels: MachineFilterLabels = {
  machine: 'Machine',
  is: 'is',
  isAnyOf: 'is any of',
  searchPlaceholder: 'Search machines…',
  empty: 'No matching machines',
  clear: 'Clear machine filter',
  offline: 'Offline',
  thisDevice: 'This device',
  tooltipTitle: 'Only showing tasks by machine',
  tooltipEditHint: 'Click to edit filter',
  formatTooltipMore: (count) => `+${count} more`,
};

/** Names shown before the rest fold into "+N". */
const SUMMARY_NAME_LIMIT = 2;

/** Maximum rows listed inside the chip hover tooltip before collapsing into "+N more". */
const TOOLTIP_ITEM_LIMIT = 5;

const styles = stylex.create({
  panel: { display: 'flex', flexDirection: 'column', width: 240 },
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
  hint: {
    flexShrink: 0,
    color: themeColors.mutedForeground,
    fontSize: 'calc(var(--ui-font-size, 14px) * 11 / 14)',
  },
  statusSlot: {
    display: 'inline-flex',
    width: themeSpace[3.5],
    height: themeSpace[3.5],
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
  statusDot: {
    width: themeSpace[1.5],
    height: themeSpace[1.5],
    borderRadius: themeRadius.full,
    backgroundColor: 'hsl(var(--muted-foreground) / 0.55)',
  },
  statusDotOnline: {
    backgroundColor: themeColors.statusSuccess,
  },
});

/** The chosen machines in selection order, as names plus how many were folded away. */
export function summarizeMachines(
  machines: readonly SidebarFilterMachine[],
  selectedMachineIds: readonly string[],
  limit = SUMMARY_NAME_LIMIT
): { names: string[]; extra: number; all: string[] } {
  const byId = new Map(machines.map((machine) => [machine.machineId, machine.name]));
  const all = selectedMachineIds.map((id) => byId.get(id) ?? id);
  return {
    names: all.slice(0, limit),
    extra: Math.max(0, all.length - limit),
    all,
  };
}

/**
 * Online machines first (this device, then chosen at open, then others by name),
 * then offline machines (chosen at open, then others by name). Fixed while the
 * panel stays open so clicking a row never moves it under the pointer.
 */
function orderMachines(
  machines: readonly SidebarFilterMachine[],
  chosenAtOpen: readonly string[]
): SidebarFilterMachine[] {
  const chosen = new Set(chosenAtOpen);
  const rank = (machine: SidebarFilterMachine) => {
    if (machine.online) {
      if (machine.isCurrentMachine) return 0;
      return chosen.has(machine.machineId) ? 1 : 2;
    }
    return chosen.has(machine.machineId) ? 3 : 4;
  };
  return [...machines].sort(
    (a, b) =>
      rank(a) - rank(b) || a.name.localeCompare(b.name) || a.machineId.localeCompare(b.machineId)
  );
}

export function MachineStatusDot({ online }: { online: boolean }) {
  return (
    <span {...stylex.props(styles.statusSlot)} aria-hidden="true">
      <span {...stylex.props(styles.statusDot, online && styles.statusDotOnline)} />
    </span>
  );
}

function MachineOption({
  machine,
  checked,
  offlineLabel,
  thisDeviceLabel,
  onToggle,
}: {
  machine: SidebarFilterMachine;
  checked: boolean;
  offlineLabel: string;
  thisDeviceLabel: string;
  onToggle: (machineId: string) => void;
}) {
  const optionProps = stylex.props(filterOptionStyles.option, filterOptionTypography.option);
  const hint = !machine.online ? offlineLabel : machine.isCurrentMachine ? thisDeviceLabel : null;
  return (
    <button
      type="button"
      role="menuitemcheckbox"
      aria-checked={checked}
      data-sidebar-machine-option={machine.machineId}
      className={optionProps.className}
      onClick={() => onToggle(machine.machineId)}
    >
      <MachineStatusDot online={machine.online} />
      <span {...stylex.props(filterOptionStyles.optionLabel)}>{machine.name}</span>
      {hint ? <span {...stylex.props(styles.hint)}>{hint}</span> : null}
      {checked ? (
        <Check {...stylex.props(filterOptionStyles.optionIcon)} aria-hidden="true" />
      ) : (
        <span {...stylex.props(filterOptionStyles.optionSpacer)} aria-hidden="true" />
      )}
    </button>
  );
}

type MachineFilterPanelProps = {
  machines: readonly SidebarFilterMachine[];
  selectedMachineIds: readonly string[];
  onToggleMachine: (machineId: string) => void;
  labels: MachineFilterLabels;
  inputRef: RefObject<HTMLInputElement | null>;
};

function MachineFilterPanel({
  machines,
  selectedMachineIds,
  onToggleMachine,
  labels,
  inputRef,
}: MachineFilterPanelProps) {
  const [query, setQuery] = useState('');
  const [chosenAtOpen] = useState(() => selectedMachineIds);
  const listRef = useRef<HTMLDivElement | null>(null);
  const ordered = useMemo(() => orderMachines(machines, chosenAtOpen), [machines, chosenAtOpen]);
  const filtered = useMemo(
    () =>
      filterFuzzyOptions(ordered, query, (machine) => ({
        primary: machine.name,
        secondary: [machine.machineId],
      })),
    [ordered, query]
  );
  const options = () => [
    ...(listRef.current?.querySelectorAll<HTMLElement>('[data-sidebar-machine-option]') ?? []),
  ];

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      if (isImeComposingNativeKeyboardEvent(event.nativeEvent)) return;
      event.preventDefault();
      const top = filtered[0];
      if (top) onToggleMachine(top.machineId);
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

  const selected = new Set(selectedMachineIds);
  return (
    <div {...stylex.props(styles.panel)}>
      <label {...stylex.props(styles.field)}>
        <Search {...stylex.props(styles.fieldGlyph)} strokeWidth={1.75} aria-hidden="true" />
        <input
          ref={inputRef}
          data-sidebar-machine-search=""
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
        aria-label={labels.machine}
        onKeyDown={handleListKeyDown}
        className={`${stylex.props(styles.list).className ?? ''} scroll-pro scrollbar-pro`}
      >
        {filtered.length === 0 ? (
          <div {...stylex.props(styles.empty, filterOptionTypography.option)}>{labels.empty}</div>
        ) : (
          filtered.map((machine) => (
            <MachineOption
              key={machine.machineId}
              machine={machine}
              checked={selected.has(machine.machineId)}
              offlineLabel={labels.offline}
              thisDeviceLabel={labels.thisDevice}
              onToggle={onToggleMachine}
            />
          ))
        )}
      </div>
    </div>
  );
}

export type MachineFilterPopoverProps = Omit<MachineFilterPanelProps, 'inputRef' | 'labels'> & {
  labels?: Partial<MachineFilterLabels>;
  trigger: ReactElement;
  tooltip?: ReactNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  openOnHover?: boolean;
  side?: 'top' | 'bottom' | 'left' | 'right';
  align?: 'start' | 'center' | 'end';
};

export function MachineFilterPopover({
  trigger,
  tooltip,
  open,
  onOpenChange,
  openOnHover = false,
  side = 'right',
  align = 'start',
  labels,
  ...panel
}: MachineFilterPopoverProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const merged = { ...defaultMachineFilterLabels, ...labels };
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
        xstyle={machinePopoverStyles.content}
      >
        <MachineFilterPanel {...panel} labels={merged} inputRef={inputRef} />
      </Popover.Content>
    </Popover.Root>
  );
}

const machinePopoverStyles = stylex.create({
  content: { padding: 0, overflow: 'hidden' },
});

export type SidebarMachineFilterBarProps = {
  machines: readonly SidebarFilterMachine[];
  selectedMachineIds: readonly string[];
  onToggleMachine: (machineId: string) => void;
  onClear: () => void;
  labels?: Partial<MachineFilterLabels>;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Compact single-name chip when sharing a row with another active filter chip. */
  compact?: boolean;
  /** Omit the outer row wrapper when placed inside a shared filter row. */
  inline?: boolean;
};

/**
 * The applied machine filter chip kept above the sidebar list while it narrows.
 * Clicking the chip reopens the searchable machine list; the cross resets to All Machines.
 */
export function SidebarMachineFilterBar({
  machines,
  selectedMachineIds,
  onToggleMachine,
  onClear,
  labels,
  open: controlledOpen,
  onOpenChange,
  compact = false,
  inline = false,
}: SidebarMachineFilterBarProps) {
  const merged = { ...defaultMachineFilterLabels, ...labels };
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = (next: boolean) => {
    setUncontrolledOpen(next);
    onOpenChange?.(next);
  };
  if (selectedMachineIds.length === 0) return null;
  const summary = summarizeMachines(machines, selectedMachineIds, compact ? 1 : SUMMARY_NAME_LIMIT);
  const fullSummary = `${merged.machine}: ${summary.all.join(', ')}`;
  const machinesById = new Map(machines.map((machine) => [machine.machineId, machine]));
  const tooltipItems = selectedMachineIds.slice(0, TOOLTIP_ITEM_LIMIT).map((id) => {
    const found = machinesById.get(id);
    return found ?? { machineId: id, name: id, online: false };
  });
  const tooltipOverflow = Math.max(0, selectedMachineIds.length - TOOLTIP_ITEM_LIMIT);
  const tooltipBody = (
    <div {...stylex.props(filterTooltipStyles.body)}>
      <div {...stylex.props(filterTooltipStyles.header)}>
        <span>{merged.tooltipTitle}</span>
        {selectedMachineIds.length > 1 ? (
          <span {...stylex.props(filterTooltipStyles.count)}>{selectedMachineIds.length}</span>
        ) : null}
      </div>
      <div {...stylex.props(filterTooltipStyles.list)}>
        {tooltipItems.map((machine) => (
          <div key={machine.machineId} {...stylex.props(filterTooltipStyles.item)}>
            <MachineStatusDot online={machine.online} />
            <span {...stylex.props(filterTooltipStyles.itemName)}>{machine.name}</span>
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
      data-sidebar-machine-filter-bar=""
      {...stylex.props(filterChipStyles.chip, compact && filterChipStyles.chipCompact)}
    >
      <MachineFilterPopover
        machines={machines}
        selectedMachineIds={selectedMachineIds}
        onToggleMachine={onToggleMachine}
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
            <Monitor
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
