import { type ComponentProps, type ReactElement, useState } from 'react';
import {
  Check,
  CheckCheck,
  CircleDot,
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
import { UserAvatar } from '@/components/user-avatar';
import type { LucideIcon } from 'lucide-react';
import type { SidebarOrganizeMode } from '@/atoms/sidebar-state';
import type { SidebarChatScope } from '@/atoms/sidebar-state';
import type { SidebarFilterMember } from '@/components/sidebar-owner-filter';

export type { SidebarOrganizeMode, SidebarChatScope, SidebarFilterMember };

export type SidebarFilterLabels = {
  triggerAriaLabel: string;
  groupLabel: string;
  tasksLabel: string;
  organizeProject: string;
  organizeUpdated: string;
  organizeStatus: string;
  updatedProjectNames: string;
  showBranchNames: string;
  hideEmptyProjects: string;
  showMyTasks: string;
  showAllTasks: string;
  memberYou: string;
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
  organizeStatus: 'Status',
  updatedProjectNames: 'Show Project',
  showBranchNames: 'Show Branch',
  hideEmptyProjects: 'Hide Empty Projects',
  showMyTasks: 'My Tasks',
  showAllTasks: 'All Tasks',
  memberYou: 'You',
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
  /** Owner candidates in the Tasks submenu, shown with two or more members. */
  members?: readonly SidebarFilterMember[];
  /** People chosen in the team scope; empty means every owner. */
  selectedMemberIds?: readonly string[];
  /** Ticks or unticks one person without closing the menu. */
  onToggleMember?: (userId: string) => void;
  showUpdatedProjectNames?: boolean;
  onShowUpdatedProjectNamesChange?: (next: boolean) => void;
  showBranchNames?: boolean;
  onShowBranchNamesChange?: (next: boolean) => void;
  /** The switch renders only while {@link organize} is 'workspace'. */
  hideEmptyProjects?: boolean;
  onHideEmptyProjectsChange?: (next: boolean) => void;
  /** The row renders only with this handler, disabled while nothing is unread. */
  onMarkAllRead?: () => void;
  hasUnreadItems?: boolean;
  labels?: Partial<SidebarFilterLabels>;
  className?: string;
  triggerClassName?: string;
  /** Use the Button size contract so the hit box and corner radius stay aligned. */
  triggerSize?: ButtonSize;
  /** Render a custom trigger instead of the default IconButton-style filter button. */
  trigger?: ReactElement;
  /** Provide both props when the trigger can remount at a different slot,
      so visibility survives the remount. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  side?: 'top' | 'bottom' | 'left' | 'right';
  align?: 'start' | 'center' | 'end';
};

const styles = stylex.create({
  /** A picker row's current value: the secondary label, truncating first. */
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
  /** The pick mark wears the hint gray of the row's other resting glyphs. */
  checkMark: {
    display: 'block',
    width: '14px',
    height: '14px',
    color: colors.tertiaryLabel,
  },
  triggerGlyphWrap: { position: 'relative', display: 'inline-flex' },
  triggerActiveDot: {
    position: 'absolute',
    top: -2,
    right: -3,
    width: 6,
    height: 6,
    borderRadius: '50%',
    backgroundColor: colors.accent,
  },
  youHint: {
    flexShrink: 0,
    color: colors.tertiaryLabel,
    fontSize: 'calc(var(--ui-font-size, 14px) * 11 / 14)',
  },
});

const SUBMENU_PLACEMENT = {
  align: 'start',
  collisionAvoidance: { side: 'flip', align: 'shift', fallbackAxisSide: 'none' },
} satisfies Pick<ComponentProps<typeof Menu.Content>, 'align' | 'collisionAvoidance'>;

/* Sizes are tuned per glyph: Lucide ink widths differ, these land inside ~12.2–12.4px. */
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

/* The row is the control; the visual-only switch shifts 2px onto the icons' 14px ink line. */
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
      /* The chevron's uneven box needs this nudge onto the 14px line. */
      className="[&>span:last-child]:-translate-x-[1.3px]"
      endContent={<span {...stylex.props(styles.valueText)}>{value}</span>}
    >
      {label}
    </Menu.SubmenuTrigger>
  );
}

/* A plain item in radio role: the hint-gray end tick is the mark; the click closes. */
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

/* Several ticks narrow a team, so the row never closes the menu. */
function MemberRow({
  member,
  checked,
  you,
  onToggle,
}: {
  member: SidebarFilterMember;
  checked: boolean;
  you: string;
  onToggle?: (userId: string) => void;
}) {
  return (
    <Menu.Item
      role="menuitemcheckbox"
      aria-checked={checked}
      closeOnClick={false}
      onClick={() => onToggle?.(member.userId)}
      icon={<UserAvatar user={member} size="mini" />}
      data-sidebar-filter-owner-row=""
      endContent={
        checked ? (
          <Check {...stylex.props(styles.checkMark)} aria-hidden="true" />
        ) : member.isCurrentUser ? (
          <span {...stylex.props(styles.youHint)}>{you}</span>
        ) : null
      }
    >
      {member.name}
    </Menu.Item>
  );
}

export function SidebarFilterMenu({
  organize,
  scope,
  onOrganizeChange,
  onScopeChange,
  members,
  selectedMemberIds = [],
  onToggleMember,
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

  const ownerMembers = members && members.length > 1 ? members : null;
  const filtersByMember = scope === 'team' && selectedMemberIds.length > 0;
  // My Tasks is "owner is you": ticking a teammate keeps you (see `toggleTaskOwnerSelection`).
  const currentUserId = members?.find((member) => member.isCurrentUser)?.userId;
  const ownerSelectedIds =
    scope === 'my' ? (currentUserId ? [currentUserId] : []) : selectedMemberIds;
  // You first — the person most often toggled sits where the submenu opens.
  const orderedMembers = ownerMembers
    ? [...ownerMembers].sort(
        (a, b) => Number(b.isCurrentUser ?? false) - Number(a.isCurrentUser ?? false)
      )
    : null;
  const organizeValue =
    organize === 'workspace'
      ? merged.organizeProject
      : organize === 'updated'
        ? merged.organizeUpdated
        : merged.organizeStatus;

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
              data-state-open={open || undefined}
              data-filter-active={filtersByMember || undefined}
              className={triggerClassName}
            >
              <span {...stylex.props(styles.triggerGlyphWrap)}>
                <SlidersHorizontal className="h-3.5 w-3.5" strokeWidth={1.5} />
                {filtersByMember ? (
                  <span {...stylex.props(styles.triggerActiveDot)} aria-hidden="true" />
                ) : null}
              </span>
            </Button>
          )
        }
      />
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
            value={organizeValue}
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
            <PickRow
              icon={menuIcon(CircleDot)}
              label={merged.organizeStatus}
              selected={organize === 'status'}
              onSelect={() => onOrganizeChange?.('status')}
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
              selected={scope === 'team' && !filtersByMember}
              onSelect={() => onScopeChange?.('team')}
            />
            {orderedMembers
              ? orderedMembers.map((member) => (
                  <MemberRow
                    key={member.userId}
                    member={member}
                    checked={ownerSelectedIds.includes(member.userId)}
                    you={merged.memberYou}
                    onToggle={onToggleMember}
                  />
                ))
              : null}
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
            {/* One 28px row slot: air around the caption reads as gaps. */}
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
