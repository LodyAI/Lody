import * as stylex from '@stylexjs/stylex';
import type { Meta, StoryObj } from '@storybook/react';
import { useState } from 'react';
import { fn } from 'storybook/test';
import type { LocalProjectBrowseDirectoryResult, LocalProjectId, MachineId } from '@lody/shared';
import {
  AddLocalProjectDialog,
  type AddLocalProjectDialogProps,
  type RemoteDirectoryOps,
  type RemoteDirectoryPickerMachine,
} from '@/components/local-projects/add-local-project-dialog';
import { Button } from '@lody/ui/button';
const storyLayout = stylex.create({
  row: {
    display: 'flex',
    height: '680px',
    'align-items': 'flex-start',
    'justify-content': 'center',
    'background-color': 'color-mix(in oklab, hsl(var(--muted) / 1) 10%, transparent)',
    padding: 'calc(var(--spacing) * 6)',
  },
});

type FakeEntry = {
  name: string;
  hints?: { git?: boolean };
  registeredProjectId?: LocalProjectId;
  error?: 'unreadable';
};

const HOME = '/Users/zoe';
const LONG_HOME =
  '/Users/zoe/Workspaces/customer-implementations/north-america/enterprise/accounts/acme-retail-platform/frontend/packages/dashboard/src/features/local-project-import';

const FAKE_TREE: Record<string, FakeEntry[]> = {
  '/': [{ name: 'Applications' }, { name: 'Library' }, { name: 'Users' }, { name: 'opt' }],
  '/Users': [{ name: 'Shared' }, { name: 'zoe' }],
  '/Users/zoe': [
    { name: 'Code' },
    { name: 'Desktop' },
    { name: 'Documents' },
    { name: 'Downloads' },
    { name: 'Movies' },
    { name: 'Music' },
    { name: 'Pictures' },
    { name: '.config' },
  ],
  '/Users/zoe/Code': [
    { name: 'design-tokens', hints: { git: true } },
    { name: 'experiments' },
    { name: 'field-notes' },
    { name: 'lody', hints: { git: true } },
    { name: 'loro', hints: { git: true }, registeredProjectId: 'lp_loro' as LocalProjectId },
    { name: 'playground' },
    { name: 'vault', error: 'unreadable' },
    { name: 'weekend-projects' },
  ],
  '/Users/zoe/Code/lody': [{ name: 'apps' }, { name: 'packages' }, { name: 'docs' }],
  '/Users/zoe/Documents': [],
  '/Users/zoe/Downloads': [{ name: 'archive' }],
  [LONG_HOME]: [{ name: 'scripts' }, { name: 'static' }, { name: 'table' }, { name: 'template' }],
};

function buildBrowseResult(path: string, tree = FAKE_TREE): LocalProjectBrowseDirectoryResult {
  const entries = (tree[path] ?? [])
    .filter((entry) => !entry.name.startsWith('.'))
    .map((entry) => ({
      name: entry.name,
      absolutePath: `${path === '/' ? '' : path}/${entry.name}`,
      isSymlink: false,
      hidden: entry.name.startsWith('.'),
      ...(entry.hints ? { hints: entry.hints } : {}),
      ...(entry.registeredProjectId ? { registeredProjectId: entry.registeredProjectId } : {}),
      ...(entry.error ? { error: entry.error } : {}),
    }));
  const parentPath = path === '/' ? null : path.slice(0, path.lastIndexOf('/')) || '/';
  return { path, parentPath, entries, truncated: false };
}

function createFakeOps(homeDir = HOME): RemoteDirectoryOps {
  const tree = structuredClone(FAKE_TREE);
  return {
    listRoots: async () => ({
      ok: true,
      value: { platform: 'darwin', pathSeparator: '/', homeDir },
    }),
    browseDir: async (_machineId, args) => {
      await new Promise((resolve) => setTimeout(resolve, 220));
      return {
        ok: true,
        // The daemon answers with the real path, which has no trailing slash.
        value: buildBrowseResult((args.absolutePath ?? homeDir).replace(/(.)\/+$/, '$1'), tree),
      };
    },
    createDirectory: async (_machineId, args) => {
      const target = `${args.parentPath}/${args.name}`;
      const siblings = tree[args.parentPath] ?? [];
      if (siblings.some((entry) => entry.name === args.name)) {
        return { ok: false, errorCode: 'already_exists', message: 'Already exists' };
      }
      tree[args.parentPath] = [...siblings, { name: args.name }];
      tree[target] = [];
      return { ok: true, value: { path: target } };
    },
    addProject: async (_machineId, args) => {
      const name = args.rootPath.split('/').pop() || args.rootPath;
      return {
        ok: true,
        value: {
          status: 'added',
          localProjectId: `lp_${name}` as LocalProjectId,
          name,
          rootPath: args.rootPath,
        },
      };
    },
  };
}

const fakeOps = createFakeOps();
const longPathOps = createFakeOps(LONG_HOME);

const offlineOps: RemoteDirectoryOps = {
  listRoots: async () => ({ ok: false, errorCode: 'timeout', message: 'No response' }),
  browseDir: async () => ({ ok: false, errorCode: 'timeout', message: 'No response' }),
  createDirectory: async () => ({ ok: false, errorCode: 'timeout', message: 'No response' }),
  addProject: async () => ({ ok: false, errorCode: 'timeout', message: 'No response' }),
};

const localAgentOffOps: RemoteDirectoryOps = {
  ...fakeOps,
  listRoots: async () => ({
    ok: false,
    errorCode: 'local_agent_disabled',
    message: 'The local agent is turned off.',
  }),
};

const ONE_MACHINE: RemoteDirectoryPickerMachine[] = [
  {
    id: 'm_macbook' as MachineId,
    name: 'MacBook Pro',
    online: true,
    ownership: { kind: 'own' },
    supportsCreateDirectory: true,
  },
];

const MANY_MACHINES: RemoteDirectoryPickerMachine[] = [
  ...ONE_MACHINE,
  {
    id: 'm_build' as MachineId,
    name: 'build-server-01',
    online: true,
    ownership: { kind: 'teammate', ownerName: 'Alex Chen' },
  },
  {
    id: 'm_studio' as MachineId,
    name: 'Mac Studio',
    online: true,
    ownership: { kind: 'own' },
    supportsCreateDirectory: true,
  },
  {
    id: 'm_old' as MachineId,
    name: 'old-laptop',
    online: false,
    ownership: { kind: 'own' },
    supportsCreateDirectory: true,
  },
];

function StoryShell({
  isMobile,
  machines,
  machinesLoading,
  ops,
  initialMachineId,
  systemPicker,
}: {
  isMobile: boolean;
  machines: RemoteDirectoryPickerMachine[];
  machinesLoading?: boolean;
  ops: RemoteDirectoryOps;
  initialMachineId?: MachineId;
  systemPicker?: AddLocalProjectDialogProps['systemPicker'];
}) {
  const [open, setOpen] = useState(true);
  return (
    <div {...stylex.props(storyLayout.row)}>
      <Button type="button" onClick={() => setOpen(true)}>
        Add local project
      </Button>
      <AddLocalProjectDialog
        open={open}
        onOpenChange={setOpen}
        isMobile={isMobile}
        machines={machines}
        machinesLoading={machinesLoading}
        initialMachineId={initialMachineId}
        systemPicker={systemPicker}
        ops={ops}
        onAdded={fn()}
        onLocateRegistered={fn()}
      />
    </div>
  );
}

const meta = {
  title: 'LocalProjects/AddLocalProjectDialog',
  component: StoryShell,
  parameters: { layout: 'fullscreen' },
  args: { isMobile: false, machines: ONE_MACHINE, ops: fakeOps },
} satisfies Meta<typeof StoryShell>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Desktop: Story = {};

export const DesktopMultipleMachines: Story = {
  args: { machines: MANY_MACHINES },
};

/** One click selects, two open; the star keeps a folder in the sidebar. */
export const DesktopExplorer: Story = {
  args: { machines: MANY_MACHINES, initialMachineId: ONE_MACHINE[0].id },
};

/** On the desktop app, this computer's row opens the system's own folder dialog. */
export const DesktopThisComputer: Story = {
  args: {
    machines: MANY_MACHINES,
    systemPicker: { machineId: ONE_MACHINE[0].id, open: fn() },
  },
};

export const DesktopLoadingMachines: Story = {
  args: { machines: [], machinesLoading: true },
};

export const DesktopMachineOffline: Story = {
  args: { machines: ONE_MACHINE, ops: offlineOps },
};

export const DesktopLocalAgentOff: Story = {
  args: { initialMachineId: ONE_MACHINE[0].id, ops: localAgentOffOps },
};

export const DesktopLongCurrentPath: Story = {
  args: { initialMachineId: ONE_MACHINE[0].id, ops: longPathOps },
};

export const Mobile: Story = {
  args: { isMobile: true },
  parameters: { viewport: { defaultViewport: 'mobile1' } },
};

export const MobileMultipleMachines: Story = {
  args: { isMobile: true, machines: MANY_MACHINES },
  parameters: { viewport: { defaultViewport: 'mobile1' } },
};

export const MobileLoadingMachines: Story = {
  args: { isMobile: true, machines: [], machinesLoading: true },
  parameters: { viewport: { defaultViewport: 'mobile1' } },
};

export const MobileLongCurrentPath: Story = {
  args: { isMobile: true, initialMachineId: ONE_MACHINE[0].id, ops: longPathOps },
  parameters: { viewport: { defaultViewport: 'mobile1' } },
};
