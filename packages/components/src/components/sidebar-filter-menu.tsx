import { type ComponentProps, type ReactElement, useState } from 'react';
import {
  Check,
  CheckCheck,
  ClipboardList,
  Clock,
  Eye,
  Folder,
  FolderX,
  GitBranch,
  LayoutGrid,
  SlidersHorizontal,
  UserRound,
  Users,
} from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space } from '@lody/ui/tokens/scales.stylex';

import { cn } from '@/lib/utils';
import { Button, type ButtonSize } from '@lody/ui/button';
import { Switch } from '@lody/ui/switch';
import { Menu } from '@/ui/menu';
import type { LucideIcon } from 'lucide-react';
import type { SidebarOrganizeMode } from '@/atoms/sidebar-state';
import type { SidebarChatScope } from '@/atoms/sidebar-state';

export type { SidebarOrganizeMode, SidebarChatScope };

export type SidebarFilterLabels = {
  triggerAriaLabel: string;
  /** Row label of the organize picker: the dimension the list is grouped by. */
  groupLabel: string;
  /** Row label of the task-scope picker. */
  tasksLabel: string;
  organizeProject: string;
  organizeUpdated: string;
  updatedProjectNames: string;
  showBranchNames: string;
  hideEmptyProjects: string;
  showMyTasks: string;
  showAllTasks: string;
  emptyMyTasks: string;
  emptyMyTasksHint: string;
  emptyAllTasks: string;
  emptyAllTasksHint: string;
  showAllTasksAction: string;
  actionsHeading: string;
  markAllRead: string;
};

const defaultLabels: SidebarFilterLabels = {
  triggerAriaLabel: 'Filter sidebar',
  groupLabel: 'View',
  tasksLabel: 'Tasks',
  organizeProject: 'Project',
  organizeUpdated: 'Updated',
  updatedProjectNames: 'Show Project',
  showBranchNames: 'Show Branch',
  hideEmptyProjects: 'Hide Empty Projects',
  showMyTasks: 'My Tasks',
  showAllTasks: 'All Tasks',
  emptyMyTasks: 'No tasks match this view',
  emptyMyTasksHint: 'Try showing every task in this workspace.',
  emptyAllTasks: 'No tasks yet',
  emptyAllTasksHint: 'Tasks in this workspace will appear here.',
  showAllTasksAction: 'Show all tasks',
  actionsHeading: 'Actions',
  markAllRead: 'Mark all as read',
};

export type SidebarFilterMenuProps = {
  organize: SidebarOrganizeMode;
  scope: SidebarChatScope;
  onOrganizeChange?: (next: SidebarOrganizeMode) => void;
  onScopeChange?: (next: SidebarChatScope) => void;
  /** Whether Updated-mode rows show their project identity line. */
  showUpdatedProjectNames?: boolean;
  onShowUpdatedProjectNamesChange?: (next: boolean) => void;
  /** Whether rows with a branch show the branch segment on their meta line. */
  showBranchNames?: boolean;
  onShowBranchNamesChange?: (next: boolean) => void;
  /** Project view only: whether projects without Session rows are hidden.
      The switch renders only while {@link organize} is 'workspace'. */
  hideEmptyProjects?: boolean;
  onHideEmptyProjectsChange?: (next: boolean) => void;
  /** Marks every unread row in the current scope read. The row renders only
      when this handler is provided, and is disabled while nothing is unread. */
  onMarkAllRead?: () => void;
  /** Whether any row in the current scope carries unread messages. */
  hasUnreadItems?: boolean;
  labels?: Partial<SidebarFilterLabels>;
  className?: string;
  triggerClassName?: string;
  /** Use the Button size contract so the hit box and corner radius stay aligned. */
  triggerSize?: ButtonSize;
  /** Render a custom trigger instead of the default IconButton-style filter button. */
  trigger?: ReactElement;
  /** Controlled open state. Provide both props when the trigger can remount at a
      different slot, so visibility survives the remount. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Where to anchor the menu. Defaults to top-start since the trigger lives in the footer. */
  side?: 'top' | 'bottom' | 'left' | 'right';
  align?: 'start' | 'center' | 'end';
};

const styles = stylex.create({
  /**
   * A submenu trigger's current value, right-aligned before the chevron: the
   * secondary label, truncating, giving way to the row's own label first.
   */
  valueText: {
    flexShrink: 1,
    minWidth: 0,
    maxWidth: '8rem',
    paddingInlineStart: space[4],
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: colors.secondaryLabel,
    fontWeight: 400,
  },
  /**
   * The pick mark on a chosen option: the hint gray every resting glyph on the
   * row already wears — the icon at its start, the chevron at its end — rather
   * than the label ink the ui package's tick indicator carries.
   */
  checkMark: {
    display: 'block',
    width: '14px',
    height: '14px',
    color: colors.tertiaryLabel,
  },
});

/** Submenus open beside their trigger row; flip sides rather than cover it. */
const SUBMENU_PLACEMENT = {
  align: 'start',
  collisionAvoidance: { side: 'flip', align: 'shift', fallbackAxisSide: 'none' },
} satisfies Pick<ComponentProps<typeof Menu.Content>, 'align' | 'collisionAvoidance'>;

/* Menu rows in this filter wear the lighter iconography the sidebar used
   before the Menu migration: 14px at a 1.75 stroke rather than the ui box's
   16px default, which read heavy next to the small switch and chevron.

   Lucide centers every glyph's ink on the same point inside the frame — the
   centers need no correction — but the inks are different widths: measured
   at the rendered 14px, Eye/FolderX/CheckCheck span 12.7px while LayoutGrid
   and GitBranch span 11.6px and ClipboardList only 10.3px. Width is what the
   eye compares across rows, so the wide family renders slightly smaller and
   the narrow glyphs slightly larger, landing every icon inside ~12.2–12.4px.
   ClipboardList stays a touch narrower: it is a tall rectangle already, and
   widening it further reads as heavier rather than wider. */
const ICON_SIZE = new Map<LucideIcon, number>([
  [LayoutGrid, 15],
  [GitBranch, 15],
  [ClipboardList, 15.5],
  [Eye, 13.5],
  [FolderX, 13.5],
  [CheckCheck, 13.5],
]);

function menuIcon(Icon: LucideIcon) {
  return <Icon size={ICON_SIZE.get(Icon) ?? 14} strokeWidth={1.75} aria-hidden="true" />;
}

function useControllableOpen(open: boolean | undefined, onOpenChange?: (open: boolean) => void) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  return {
    open: open ?? uncontrolledOpen,
    handleOpenChange: (next: boolean) => {
      setUncontrolledOpen(next);
      onOpenChange?.(next);
    },
  };
}

/* Switch row that keeps the menu open on click. The whole row is the control;
   the Switch is a purely visual state indicator (clicks land on the item).

   The track's right edge rests 12px off the menu's edge, while the leading
   icon ink starts 14px in — measured across a row the trailing side read
   tighter than the leading one. The 2px shift lands both ink edges on the
   same 14px line, the way the reference menu airs its trailing controls. */
function ToggleRow({
  icon,
  label,
  checked,
  onToggle,
  kind,
}: {
  icon: ComponentProps<typeof Menu.Item>['icon'];
  label: string;
  checked: boolean;
  onToggle?: (next: boolean) => void;
  /** Names the segment this switch controls, for tests and story asserts. */
  kind: 'project' | 'branch' | 'empty-projects';
}) {
  return (
    <Menu.Item
      role="menuitemcheckbox"
      aria-checked={checked}
      closeOnClick={false}
      onClick={() => onToggle?.(!checked)}
      icon={icon}
      data-sidebar-filter-project-names={kind === 'project' ? '' : undefined}
      data-sidebar-filter-branch-names={kind === 'branch' ? '' : undefined}
      data-sidebar-filter-hide-empty-projects={kind === 'empty-projects' ? '' : undefined}
      endContent={
        <Switch
          checked={checked}
          aria-hidden="true"
          tabIndex={-1}
          className="pointer-events-none shrink-0 -translate-x-[2px]"
        />
      }
    >
      {label}
    </Menu.Item>
  );
}

/* Submenu trigger row: icon and label left, current value + chevron right. */
function ValueSubTrigger({
  icon,
  label,
  value,
}: {
  icon: ComponentProps<typeof Menu.SubmenuTrigger>['icon'];
  label: string;
  value: string;
}) {
  return (
    <Menu.SubmenuTrigger
      icon={icon}
      /* The submenu chevron shares the toggle rows' trailing line: the 12px
         resting inset plus its glyph's uneven box land the ink 1.3px short of
         the switch track's shifted edge, so the nudge here is negative. */
      className="[&>span:last-child]:-translate-x-[1.3px]"
      endContent={<span {...stylex.props(styles.valueText)}>{value}</span>}
    >
      {label}
    </Menu.SubmenuTrigger>
  );
}

/* One option inside a picker's submenu. A radio row in role, rendered as a
   plain item so the selection mark is the hint-gray tick at the end rather
   than the ui package's label-ink indicator. Picking one value answers the
   question the menu asked, so the click still closes it. */
function PickRow({
  icon,
  label,
  selected,
  onSelect,
}: {
  icon: ComponentProps<typeof Menu.Item>['icon'];
  label: string;
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <Menu.Item
      role="menuitemradio"
      aria-checked={selected}
      onClick={onSelect}
      icon={icon}
      endContent={
        selected ? <Check {...stylex.props(styles.checkMark)} aria-hidden="true" /> : null
      }
    >
      {label}
    </Menu.Item>
  );
}

export function SidebarFilterMenu({
  organize,
  scope,
  onOrganizeChange,
  onScopeChange,
  showUpdatedProjectNames = true,
  onShowUpdatedProjectNamesChange,
  showBranchNames = false,
  onShowBranchNamesChange,
  hideEmptyProjects = true,
  onHideEmptyProjectsChange,
  onMarkAllRead,
  hasUnreadItems = false,
  labels,
  className,
  triggerClassName,
  triggerSize = 'small',
  trigger,
  open: controlledOpen,
  onOpenChange,
  side = 'top',
  align = 'start',
}: SidebarFilterMenuProps) {
  const merged = { ...defaultLabels, ...labels };
  const { open, handleOpenChange } = useControllableOpen(controlledOpen, onOpenChange);

  return (
    <Menu.Root open={open} onOpenChange={handleOpenChange}>
      <Menu.Trigger
        render={
          trigger ?? (
            <Button
              type="button"
              variant="ghost"
              size={triggerSize}
              icon
              aria-label={merged.triggerAriaLabel}
              className={triggerClassName}
            >
              <SlidersHorizontal className="h-3.5 w-3.5" strokeWidth={1.5} />
            </Button>
          )
        }
      />
      {/* One flat menu: no separators between a handful of rows. It is wider
          than the 200px floor so the value column of the picker rows reads at
          a glance instead of truncating. */}
      <Menu.Content
        side={side}
        align={align}
        sideOffset={6}
        className={cn('min-w-[240px]', className)}
      >
        <Menu.Submenu>
          <ValueSubTrigger
            icon={menuIcon(LayoutGrid)}
            label={merged.groupLabel}
            value={organize === 'workspace' ? merged.organizeProject : merged.organizeUpdated}
          />
          <Menu.Content {...SUBMENU_PLACEMENT}>
            <PickRow
              icon={menuIcon(Folder)}
              label={merged.organizeProject}
              selected={organize === 'workspace'}
              onSelect={() => onOrganizeChange?.('workspace')}
            />
            <PickRow
              icon={menuIcon(Clock)}
              label={merged.organizeUpdated}
              selected={organize === 'updated'}
              onSelect={() => onOrganizeChange?.('updated')}
            />
          </Menu.Content>
        </Menu.Submenu>
        <Menu.Submenu>
          <ValueSubTrigger
            icon={menuIcon(ClipboardList)}
            label={merged.tasksLabel}
            value={scope === 'my' ? merged.showMyTasks : merged.showAllTasks}
          />
          <Menu.Content {...SUBMENU_PLACEMENT}>
            <PickRow
              icon={menuIcon(UserRound)}
              label={merged.showMyTasks}
              selected={scope === 'my'}
              onSelect={() => onScopeChange?.('my')}
            />
            <PickRow
              icon={menuIcon(Users)}
              label={merged.showAllTasks}
              selected={scope === 'team'}
              onSelect={() => onScopeChange?.('team')}
            />
          </Menu.Content>
        </Menu.Submenu>
        <ToggleRow
          icon={menuIcon(Eye)}
          label={merged.updatedProjectNames}
          checked={showUpdatedProjectNames}
          onToggle={onShowUpdatedProjectNamesChange}
          kind="project"
        />
        <ToggleRow
          icon={menuIcon(GitBranch)}
          label={merged.showBranchNames}
          checked={showBranchNames}
          onToggle={onShowBranchNamesChange}
          kind="branch"
        />
        {organize === 'workspace' ? (
          <ToggleRow
            icon={menuIcon(FolderX)}
            label={merged.hideEmptyProjects}
            checked={hideEmptyProjects}
            onToggle={onHideEmptyProjectsChange}
            kind="empty-projects"
          />
        ) : null}
        {onMarkAllRead ? (
          <Menu.Group>
            {/* A caption row in the menu's own rhythm: one 28px slot, flush
                with the rows beside it — extra air around it is what makes a
                menu read as gaps rather than sections. The reference caption
                is sentence case, so the ui uppercase treatment is dropped. */}
            <Menu.GroupLabel className="normal-case tracking-normal">
              {merged.actionsHeading}
            </Menu.GroupLabel>
            <Menu.Item
              icon={menuIcon(CheckCheck)}
              disabled={!hasUnreadItems}
              onClick={onMarkAllRead}
              data-sidebar-filter-mark-all-read=""
            >
              {merged.markAllRead}
            </Menu.Item>
          </Menu.Group>
        ) : null}
      </Menu.Content>
    </Menu.Root>
  );
}

SidebarFilterMenu.displayName = 'SidebarFilterMenu';
