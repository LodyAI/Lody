// @vitest-environment jsdom
import { act } from 'react';
import { createStore, Provider } from 'jotai';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { LocalProjectId, MachineId } from '@lody/shared';

type ShownToast = { title: unknown; action?: { onClick: () => void } };
const shown = vi.hoisted(() => [] as ShownToast[]);
vi.mock('../src/lib/toast', () => {
  const show = (title: unknown, options?: { action?: { onClick: () => void } }) =>
    shown.push({ title, action: options?.action });
  return {
    toast: Object.assign(show, { error: show, warning: show, info: show, dismiss: () => {} }),
  };
});

import { localProbeResultAtom } from '../src/atoms/local-probe';
import {
  useSystemFolderPicker,
  type SystemFolderPicker,
} from '../src/components/local-projects/use-system-folder-picker';

const thisMachine = 'machine-this' as MachineId;
type Host = { __LODY_ELECTRON__?: boolean; ipc?: unknown };
const host = window as unknown as Host;

let root: Root;
let container: HTMLDivElement;
let picker: SystemFolderPicker | null;
let selection: unknown;
let asked: unknown[];
let added: string[];
let reported: string[];

function Probe() {
  picker = useSystemFolderPicker({
    addProject: async (_machineId, { rootPath }) => {
      added.push(rootPath);
      return rootPath === '/broken'
        ? { ok: false, message: 'Not a folder' }
        : {
            ok: true,
            value: {
              status: rootPath === '/known' ? 'existing' : 'added',
              localProjectId: 'p' as LocalProjectId,
              name: 'p',
              rootPath,
            },
          };
    },
    onAdded: (info) => reported.push(`added ${info.machineId} ${info.rootPath}`),
    onLocateRegistered: (machineId) => reported.push(`located ${machineId}`),
  });
  return null;
}

async function render() {
  const store = createStore();
  store.set(localProbeResultAtom, { ok: true, machineId: thisMachine, homeDir: '/Users/zoe' });
  await act(async () =>
    root.render(
      <Provider store={store}>
        <Probe />
      </Provider>
    )
  );
}

async function choose(next: unknown, defaultPath?: string) {
  selection = next;
  await act(async () => picker!.open(defaultPath));
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  shown.length = 0;
  asked = [];
  added = [];
  reported = [];
  host.__LODY_ELECTRON__ = true;
  host.ipc = {
    invoke: async (channel: string, ...args: unknown[]) => {
      if (channel !== 'localProjects.selectDirectory') return undefined;
      asked.push(args[0]);
      return selection;
    },
    on: () => () => undefined,
    send: () => undefined,
  };
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  delete host.__LODY_ELECTRON__;
  delete host.ipc;
});

it('adds the folder chosen in the system dialog and reports how it ended', async () => {
  await render();
  expect(picker?.machineId).toBe(thisMachine);

  await choose(null);
  expect(added).toEqual([]);

  await choose({ rootPath: '/work/app', machineId: thisMachine }, '/work');
  expect(asked).toEqual([undefined, { defaultPath: '/work' }]);
  await choose({ rootPath: '/known', machineId: thisMachine });
  expect(reported).toEqual([`added ${thisMachine} /work/app`, `located ${thisMachine}`]);

  await choose({ rootPath: '/broken', machineId: thisMachine });
  expect(shown.map((item) => item.title)).toEqual(['Not a folder']);
});

it('takes the home folder only after a second confirmation', async () => {
  await render();
  await choose({ rootPath: '/Users/zoe', machineId: thisMachine });
  expect(added).toEqual([]);
  expect(shown).toHaveLength(1);
  await act(async () => shown[0]!.action!.onClick());
  expect(added).toEqual(['/Users/zoe']);
});

it('keeps the chosen folder when the local agent is off, and offers to turn it on', async () => {
  await render();
  await choose({ rootPath: '/work/app', errorCode: 'local_agent_disabled', message: 'Off' });
  expect(added).toEqual([]);
  expect(shown[0]?.action).toBeDefined();
});

it('offers no system dialog in a browser', async () => {
  delete host.__LODY_ELECTRON__;
  await render();
  expect(picker).toBeNull();
});
