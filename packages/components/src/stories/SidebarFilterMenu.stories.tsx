import { colors as uiColors } from '@lody/ui/tokens/colors.stylex';
import { Tooltip } from '@lody/ui/tooltip';
import * as stylex from '@stylexjs/stylex';
import type { Meta, StoryObj } from '@storybook/react';
import { useState } from 'react';

import {
  SidebarFilterMenu,
  type SidebarFilterMachine,
  type SidebarFilterMember,
} from '@/components/sidebar-filter-menu';
import { filterChipStyles } from '@/components/sidebar-filter-option-styles';
import { toggleTaskMachineSelection, toggleTaskOwnerSelection } from '@/lib/session-visibility';
import { SidebarOwnerFilterBar } from '@/components/sidebar-owner-filter';
import { SidebarMachineFilterBar } from '@/components/sidebar-machine-filter';
import type { SidebarChatScope, SidebarOrganizeMode } from '@/atoms/sidebar-state';
const storyLayoutStyles = stylex.create({
  caption: {
    fontSize: 'var(--text-xs)',
    lineHeight: 'var(--text-xs--line-height)',
    letterSpacing: 'var(--tracking-wide)',
    color: 'color-mix(in oklab, hsl(var(--sidebar-foreground-muted) / 1) 70%, transparent)',
    textTransform: 'uppercase',
  },
  canvas: {
    borderRadius: 'var(--radius-lg)',
    borderStyle: 'solid',
    borderWidth: '1px',
    borderColor: 'color-mix(in oklab, hsl(var(--sidebar-border) / 1) 60%, transparent)',
    backgroundColor: 'color-mix(in oklab, hsl(var(--background) / 1) 40%, transparent)',
    padding: 'calc(var(--spacing) * 3)',
    fontSize: 'var(--text-xs)',
    lineHeight: 'var(--text-xs--line-height)',
  },
  label: {
    fontWeight: 'var(--font-weight-medium)',
  },
  caption2: {
    marginTop: 'calc(var(--spacing) * 3)',
    fontSize: 'var(--text-xs)',
    lineHeight: 'var(--text-xs--line-height)',
    color: 'hsl(var(--sidebar-foreground-muted) / 1)',
  },
});

const storyLayout = stylex.create({
  row: {
    display: 'flex',
    'min-height': '260px',
    'align-items': 'flex-end',
    gap: 'calc(var(--spacing) * 6)',
    'border-radius': 'var(--radius-2xl)',
    'background-color': 'hsl(var(--sidebar-background) / 1)',
    padding: 'calc(var(--spacing) * 6)',
    color: 'hsl(var(--sidebar-foreground) / 1)',
  },
  stack: {
    display: 'flex',
    flex: '1',
    'flex-direction': 'column',
    gap: 'calc(var(--spacing) * 2)',
  },
  label: {
    color: 'hsl(var(--sidebar-foreground-muted) / 1)',
  },
  section: {
    'margin-top': 'calc(var(--spacing) * 1)',
  },
  row2: {
    display: 'flex',
    'align-items': 'center',
    'justify-content': 'flex-end',
  },
});

function FilterShell({
  organize: organizeArg,
  scope: scopeArg,
  defaultOpen,
  members,
  memberIds: memberIdsArg = [],
  machines,
  machineIds: machineIdsArg = [],
}: {
  organize: SidebarOrganizeMode;
  scope: SidebarChatScope;
  defaultOpen?: boolean;
  members?: SidebarFilterMember[];
  memberIds?: string[];
  machines?: SidebarFilterMachine[];
  machineIds?: string[];
}) {
  const [organize, setOrganize] = useState<SidebarOrganizeMode>(organizeArg);
  const [selection, setSelection] = useState<{
    scope: SidebarChatScope;
    memberIds: readonly string[];
  }>({ scope: scopeArg, memberIds: memberIdsArg });
  const [selectedMachines, setSelectedMachines] = useState<string[]>(machineIdsArg);
  const scope = selection.scope;
  const setScope = (next: SidebarChatScope) => setSelection({ scope: next, memberIds: [] });
  const [open, setOpen] = useState(!!defaultOpen);
  const currentUserId = members?.find((member) => member.isCurrentUser)?.userId;
  const [showUpdatedProjectNames, setShowUpdatedProjectNames] = useState(true);
  const [showBranchNames, setShowBranchNames] = useState(false);
  const [hideEmptyProjects, setHideEmptyProjects] = useState(true);
  const [hasUnreadItems, setHasUnreadItems] = useState(true);

  return (
    <div {...stylex.props(storyLayout.row)}>
      <div {...stylex.props(storyLayout.stack)}>
        <div {...stylex.props(storyLayoutStyles.caption)}>State</div>
        <div {...stylex.props(storyLayoutStyles.canvas)}>
          <div>
            <span {...stylex.props(storyLayout.label)}>Organize:</span>{' '}
            <span {...stylex.props(storyLayoutStyles.label)}>{organize}</span>
          </div>
          <div {...stylex.props(storyLayout.section)}>
            <span {...stylex.props(storyLayout.label)}>Scope:</span>{' '}
            <span {...stylex.props(storyLayoutStyles.label)}>
              {scope}
              {selection.memberIds.length > 0 ? ` · ${selection.memberIds.join(', ')}` : ''}
            </span>
          </div>
          {machines && machines.length > 1 ? (
            <div {...stylex.props(storyLayout.section)}>
              <span {...stylex.props(storyLayout.label)}>Machines:</span>{' '}
              <span {...stylex.props(storyLayoutStyles.label)}>
                {selectedMachines.length > 0 ? selectedMachines.join(', ') : 'all'}
              </span>
            </div>
          ) : null}
          <div {...stylex.props(storyLayout.section)}>
            <span {...stylex.props(storyLayout.label)}>Project line:</span>{' '}
            <span {...stylex.props(storyLayoutStyles.label)}>
              {showUpdatedProjectNames ? 'on' : 'off'}
            </span>
          </div>
          <div {...stylex.props(storyLayout.section)}>
            <span {...stylex.props(storyLayout.label)}>Branch line:</span>{' '}
            <span {...stylex.props(storyLayoutStyles.label)}>{showBranchNames ? 'on' : 'off'}</span>
          </div>
          <div {...stylex.props(themeStyles.spaced)}>
            <span {...stylex.props(themeStyles.hint)}>Hide empty projects:</span>{' '}
            <span {...stylex.props(themeStyles.layout)}>{hideEmptyProjects ? 'on' : 'off'}</span>
          </div>
          <div {...stylex.props(themeStyles.spaced)}>
            <span {...stylex.props(themeStyles.hint)}>Unread rows:</span>{' '}
            <span {...stylex.props(themeStyles.layout)}>{hasUnreadItems ? 'yes' : 'none'}</span>
          </div>
        </div>
        <p {...stylex.props(storyLayoutStyles.caption2)}>
          Click the filter icon to open the menu. Selections update the panel above.
        </p>
      </div>
      <div {...stylex.props(storyLayout.row2)}>
        <SidebarFilterMenu
          organize={organize}
          scope={scope}
          onOrganizeChange={setOrganize}
          onScopeChange={setScope}
          members={members}
          selectedMemberIds={selection.memberIds}
          onToggleMember={(userId) =>
            setSelection((prev) => toggleTaskOwnerSelection(prev, userId, currentUserId))
          }
          machines={machines}
          selectedMachineIds={selectedMachines}
          onToggleMachine={(machineId) =>
            setSelectedMachines((prev) => toggleTaskMachineSelection(prev, machineId))
          }
          onClearMachines={() => setSelectedMachines([])}
          open={open}
          onOpenChange={setOpen}
          showUpdatedProjectNames={showUpdatedProjectNames}
          onShowUpdatedProjectNamesChange={setShowUpdatedProjectNames}
          showBranchNames={showBranchNames}
          onShowBranchNamesChange={setShowBranchNames}
          hideEmptyProjects={hideEmptyProjects}
          onHideEmptyProjectsChange={setHideEmptyProjects}
          hasUnreadItems={hasUnreadItems}
          onMarkAllRead={() => setHasUnreadItems(false)}
          {...(defaultOpen ? { side: 'top', align: 'end' } : null)}
        />
      </div>
    </div>
  );
}

const meta = {
  title: 'Sidebar/SidebarFilterMenu',
  component: FilterShell,
  parameters: {
    layout: 'padded',
  },
  tags: ['autodocs'],
  args: {
    organize: 'workspace',
    scope: 'my',
  },
  argTypes: {
    organize: {
      control: 'inline-radio',
      options: ['workspace', 'updated', 'status'],
    },
    scope: {
      control: 'inline-radio',
      options: ['my', 'team'],
    },
  },
} satisfies Meta<typeof FilterShell>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const UpdatedMode: Story = {
  args: {
    organize: 'updated',
    scope: 'my',
  },
};

export const TeamScope: Story = {
  args: {
    organize: 'workspace',
    scope: 'team',
  },
};

const FIRST = ['Alice', 'Bob', 'Carol', 'Dave', 'Erin', 'Frank', 'Grace', 'Heidi', 'Ivan', 'Judy'];
const LAST = ['Wang', 'Chen', 'Liu', 'Zhou', 'Lin'];
/** A 50-person workspace: you plus 49 synthetic teammates. */
const teamMembers: SidebarFilterMember[] = [
  { userId: 'u-me', name: 'Sam Lee', isCurrentUser: true },
  ...Array.from({ length: 49 }, (_, index) => ({
    userId: `u-${index}`,
    name: `${FIRST[index % FIRST.length]} ${LAST[Math.floor(index / FIRST.length) % LAST.length]}`,
  })),
];

export const OwnerFilterApplied: Story = {
  args: {
    organize: 'status',
    scope: 'team',
    members: teamMembers,
    memberIds: ['u-0', 'u-11', 'u-22'],
    defaultOpen: true,
  },
};

export const OwnerListLargeTeam: Story = {
  args: {
    organize: 'status',
    scope: 'team',
    members: teamMembers,
    memberIds: ['u-0', 'u-11', 'u-22'],
    defaultOpen: true,
  },
};

function OwnerBarShell({ memberIds }: { memberIds: string[] }) {
  const [selected, setSelected] = useState<string[]>(memberIds);
  return (
    <div {...stylex.props(barStoryStyles.sidebar)}>
      <SidebarOwnerFilterBar
        members={teamMembers}
        selectedMemberIds={selected}
        onToggleMember={(id) =>
          setSelected((prev) =>
            prev.includes(id) ? prev.filter((value) => value !== id) : [...prev, id]
          )
        }
        onClear={() => setSelected([])}
      />
    </div>
  );
}

const barStoryStyles = stylex.create({
  sidebar: {
    width: 260,
    paddingBlock: 'calc(var(--spacing) * 3)',
    borderRadius: 'var(--radius-lg)',
    backgroundColor: 'hsl(var(--sidebar-background) / 1)',
    color: 'hsl(var(--sidebar-foreground) / 1)',
  },
  sidebarWide: {
    width: 300,
    minHeight: 240,
    paddingTop: 'calc(var(--spacing) * 3)',
    borderRadius: 'var(--radius-lg)',
    backgroundColor: 'hsl(var(--sidebar-background) / 1)',
    color: 'hsl(var(--sidebar-foreground) / 1)',
  },
});

export const OwnerFilterBarOnePerson: StoryObj<typeof OwnerBarShell> = {
  render: () => <OwnerBarShell memberIds={['u-0']} />,
};

export const OwnerFilterBarSeveral: StoryObj<typeof OwnerBarShell> = {
  render: () => <OwnerBarShell memberIds={['u-0', 'u-11', 'u-22', 'u-33']} />,
};

const sampleMachines: SidebarFilterMachine[] = [
  { machineId: 'm-local', name: 'MacBook Pro', online: true, isCurrentMachine: true },
  { machineId: 'm-studio', name: 'Mac Studio', online: true },
  { machineId: 'm-cloud', name: 'prod-us-west-arm64-builder-01', online: true },
  { machineId: 'm-gpu', name: 'GPU Rig 02', online: true },
  { machineId: 'm-old', name: 'Linux Workstation', online: false },
  { machineId: 'm-mini', name: 'Home Mac mini', online: false },
  { machineId: 'm-ci', name: 'Build Runner A', online: true },
  { machineId: 'm-stage', name: 'Staging Node 04', online: false },
];

export const MachineFilterApplied: Story = {
  args: {
    organize: 'status',
    scope: 'team',
    members: teamMembers.slice(0, 4),
    machines: sampleMachines,
    machineIds: ['m-studio', 'm-old'],
    defaultOpen: true,
  },
};

function MachineBarShell({ machineIds }: { machineIds: string[] }) {
  const [selected, setSelected] = useState<string[]>(machineIds);
  return (
    <div {...stylex.props(barStoryStyles.sidebar)}>
      <SidebarMachineFilterBar
        machines={sampleMachines}
        selectedMachineIds={selected}
        onToggleMachine={(id) => setSelected((prev) => toggleTaskMachineSelection(prev, id))}
        onClear={() => setSelected([])}
      />
    </div>
  );
}

export const MachineFilterBarOne: StoryObj<typeof MachineBarShell> = {
  render: () => <MachineBarShell machineIds={['m-studio']} />,
};

export const MachineFilterBarSeveral: StoryObj<typeof MachineBarShell> = {
  render: () => <MachineBarShell machineIds={['m-local', 'm-studio', 'm-old']} />,
};

function CombinedFilterBarShell() {
  const [owners, setOwners] = useState<string[]>(['u-0', 'u-11']);
  const [machines, setMachines] = useState<string[]>([
    'm-local',
    'm-studio',
    'm-cloud',
    'm-gpu',
    'm-old',
    'm-mini',
    'm-ci',
    'm-stage',
  ]);
  const compact = owners.length > 0 && machines.length > 0;
  return (
    <div {...stylex.props(barStoryStyles.sidebarWide)}>
      <Tooltip.Provider delay={300}>
        <div {...stylex.props(filterChipStyles.row)}>
          <SidebarOwnerFilterBar
            members={teamMembers}
            selectedMemberIds={owners}
            onToggleMember={(id) =>
              setOwners((prev) =>
                prev.includes(id) ? prev.filter((value) => value !== id) : [...prev, id]
              )
            }
            onClear={() => setOwners([])}
            inline
            compact={compact}
          />
          <SidebarMachineFilterBar
            machines={sampleMachines}
            selectedMachineIds={machines}
            onToggleMachine={(id) => setMachines((prev) => toggleTaskMachineSelection(prev, id))}
            onClear={() => setMachines([])}
            inline
            compact={compact}
          />
        </div>
      </Tooltip.Provider>
    </div>
  );
}

export const OwnerAndMachineFilterBars: StoryObj<typeof CombinedFilterBarShell> = {
  render: () => <CombinedFilterBarShell />,
};

const themeStyles = stylex.create({
  spaced: { marginTop: 'calc(var(--spacing) * 1)' },
  hint: { color: uiColors.secondaryLabel },
  layout: { fontWeight: 500 },
});
