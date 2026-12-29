// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import type { MachineId } from '@lody/shared';
import {
  RemoteDirectoryPicker,
  type RemoteDirectoryOps,
  type RemoteDirectoryPickerMachine,
} from '../src/components/local-projects/add-local-project-dialog';
import { initI18n } from '../src/i18n';
import { createStore, Provider } from 'jotai';
import { localAgentEnabledAtom } from '../src/atoms/local-probe';
import { useLocalAgentOffMachineId } from '../src/hooks/use-enable-local-agent';
import { MobileAddLocalProjectFlow } from '../src/components/local-projects/mobile-add-local-project-flow';

const ownMachineId = 'machine-own' as MachineId;
const teammateMachineId = 'machine-team' as MachineId;

const machines: RemoteDirectoryPickerMachine[] = [
  {
    id: ownMachineId,
    name: 'My Mac',
    online: true,
    ownership: { kind: 'own' },
    supportsCreateDirectory: true,
  },
  {
    id: teammateMachineId,
    name: 'Build server',
    online: true,
    ownership: { kind: 'teammate', ownerName: 'Alex Chen' },
  },
];

function findMachineButton(name: string): HTMLButtonElement {
  const button = Array.from(document.body.querySelectorAll('button')).find((candidate) =>
    candidate.textContent?.includes(name)
  );
  if (!button) throw new Error(`Expected machine button for ${name}`);
  return button;
}

function createOps() {
  const listRoots = vi.fn<RemoteDirectoryOps['listRoots']>(async () => ({
    ok: true,
    value: { platform: 'darwin', pathSeparator: '/', homeDir: '/Users/zoe' },
  }));
  const browseDir = vi.fn<RemoteDirectoryOps['browseDir']>(async () => ({
    ok: true,
    value: {
      path: '/Users/zoe',
      parentPath: null,
      entries: [],
      truncated: false,
    },
  }));
  const ops: RemoteDirectoryOps = {
    listRoots,
    browseDir,
    createDirectory: async () => ({ ok: false, message: 'Unexpected create' }),
    addProject: vi.fn(),
  };
  return { listRoots, browseDir, ops };
}

/**
 * Installs a fake desktop bridge. Test files share one page, so the local platform's
 * workspace poll, once another file starts it, can call the bridge at any time. It gets the
 * reply it has without a bridge and never reaches `invoke`.
 */
function installIpc(invoke: (channel: string) => unknown): void {
  (window as unknown as { ipc?: unknown }).ipc = {
    invoke: async (channel: string) =>
      channel === 'localPlatform.getSnapshot' ? undefined : invoke(channel),
    on: () => () => undefined,
    send: () => undefined,
  };
}

describe('RemoteDirectoryPicker machine ownership', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    await initI18n('en');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    if (root) {
      act(() => root?.unmount());
    }
    root = undefined;
    container?.remove();
    container = undefined;
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it.each([RemoteDirectoryPicker, MobileAddLocalProjectFlow])(
    'offers a keyboard-accessible create form and then adds the new path (%#)',
    async (Picker) => {
      const { ops } = createOps();
      const created: string[] = [];
      const added: string[] = [];
      ops.browseDir = async (_id, args) => ({
        ok: true,
        value: { path: args.absolutePath!, parentPath: '/Users', entries: [], truncated: false },
      });
      ops.createDirectory = async (_id, args) => {
        const target = `${args.parentPath}/${args.name}`;
        created.push(target);
        return { ok: true, value: { path: target } };
      };
      ops.addProject = async (_id, args) => {
        added.push(args.rootPath);
        return { ok: false, message: 'Synthetic registration failure' };
      };
      await act(async () =>
        root?.render(
          <Picker
            machines={machines}
            initialMachineId={ownMachineId}
            ops={ops}
            onAdded={vi.fn()}
            onClose={vi.fn()}
          />
        )
      );
      const button = (name: string) => {
        const value = Array.from(container!.querySelectorAll('button')).find(
          (el) => el.textContent === name
        );
        if (!value) throw new Error(`Missing ${name} button`);
        return value;
      };
      await act(async () => button('New folder').click());
      const input = container!.querySelector<HTMLInputElement>('input[aria-label="Folder name"]')!;
      expect(document.activeElement).toBe(input);
      expect(button('Create').disabled).toBe(true);
      expect(button('Add').disabled).toBe(true);
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
          input,
          'new'
        );
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(button('Create').disabled).toBe(false);
      await act(async () => {
        container!
          .querySelector('form')!
          .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });
      expect(created).toEqual(['/Users/zoe/new']);
      expect(added).toEqual([]);
      expect(container!.querySelector('form')).toBeNull();
      expect(button('Add').disabled).toBe(false);
      await act(async () => button('Add').click());
      expect(added).toEqual(['/Users/zoe/new']);
      expect(container!.textContent).toContain('Synthetic registration failure');
    }
  );

  it('turns the local agent on from the error panel and repeats the listing', async () => {
    const { ops, listRoots } = createOps();
    listRoots.mockResolvedValueOnce({
      ok: false,
      errorCode: 'local_agent_disabled',
      message: 'The local agent is turned off.',
    });
    const invoked: string[] = [];
    installIpc((channel) => {
      invoked.push(channel);
      if (channel === 'cli.setAutoStartEnabled') return { ok: true, enabled: true };
      if (channel === 'cli.getState') {
        return {
          phase: 'running',
          desiredState: 'running',
          localAgentEnabled: true,
          updatedAtMs: 0,
          preventSleepEnabled: false,
          startupStage: 'ready',
          runtime: {
            phase: 'running',
            machineId: ownMachineId,
            pid: 1,
            updatedAtMs: 0,
            issues: [],
          },
        };
      }
      throw new Error(`Unexpected ${channel}`);
    });
    try {
      await act(async () =>
        root?.render(
          <RemoteDirectoryPicker
            machines={machines}
            initialMachineId={ownMachineId}
            ops={ops}
            onAdded={vi.fn()}
            onClose={vi.fn()}
          />
        )
      );
      expect(container!.textContent).toContain('Local agent is off');
      expect(container!.textContent).toContain('Open settings');
      await act(async () => findMachineButton('Turn on local agent').click());
      expect(invoked).toEqual(['cli.setAutoStartEnabled', 'cli.getState']);
      expect(listRoots).toHaveBeenCalledTimes(2);
      expect(container!.textContent).not.toContain('Local agent is off');
    } finally {
      delete (window as unknown as { ipc?: unknown }).ipc;
    }
  });

  it('hides creation for an older daemon while retaining Add', async () => {
    const { ops } = createOps();
    await act(async () =>
      root?.render(
        <RemoteDirectoryPicker
          machines={[{ ...machines[0], supportsCreateDirectory: false }]}
          initialMachineId={ownMachineId}
          ops={ops}
          onAdded={vi.fn()}
          onClose={vi.fn()}
        />
      )
    );
    expect(container!.textContent).not.toContain('New folder');
    expect(
      Array.from(container!.querySelectorAll('button')).find((el) => el.textContent === 'Add')
        ?.disabled
    ).toBe(false);
  });

  it.each([
    ['already_exists', 'A file or folder with this name already exists.'],
    [
      'execution_failed',
      "Can't confirm creation. Reconnect and refresh the parent folder before retrying.",
    ],
  ])('renders %s and retains the editable name', async (errorCode, message) => {
    const { ops } = createOps();
    ops.createDirectory = async () => ({
      ok: false,
      errorCode,
      message: 'Synthetic failure',
    });
    await act(async () =>
      root?.render(
        <RemoteDirectoryPicker
          machines={machines}
          initialMachineId={ownMachineId}
          ops={ops}
          onAdded={vi.fn()}
          onClose={vi.fn()}
        />
      )
    );
    await act(async () =>
      Array.from(container!.querySelectorAll('button'))
        .find((el) => el.textContent === 'New folder')!
        .click()
    );
    const input = container!.querySelector<HTMLInputElement>('input[aria-label="Folder name"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        input,
        'existing'
      );
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      container!
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(input.value).toBe('existing');
    expect(input.disabled).toBe(false);
    expect(container!.querySelector('[role="alert"]')?.textContent).toBe(message);
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(container!.querySelector('form')).toBeNull();
    expect(container!.querySelector('[role="alert"]')).toBeNull();
  });

  it('explains teammate ownership without sending a browse request', async () => {
    const { listRoots, browseDir, ops } = createOps();

    await act(async () => {
      root?.render(
        <RemoteDirectoryPicker machines={machines} ops={ops} onAdded={vi.fn()} onClose={vi.fn()} />
      );
    });

    await act(async () => {
      findMachineButton('Build server').click();
    });

    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain(
      'This machine belongs to Alex Chen'
    );
    expect(listRoots).not.toHaveBeenCalled();
    expect(browseDir).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('Choose a machine');

    await act(async () => {
      findMachineButton('My Mac').click();
    });

    expect(listRoots).toHaveBeenCalledWith(ownMachineId);
    expect(browseDir).toHaveBeenCalledWith(ownMachineId, {
      absolutePath: '/Users/zoe',
    });
  });

  it('does not auto-browse a teammate machine supplied as the initial selection', async () => {
    const { listRoots, browseDir, ops } = createOps();

    await act(async () => {
      root?.render(
        <RemoteDirectoryPicker
          machines={machines}
          initialMachineId={teammateMachineId}
          ops={ops}
          onAdded={vi.fn()}
          onClose={vi.fn()}
        />
      );
    });

    expect(listRoots).not.toHaveBeenCalled();
    expect(browseDir).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('Choose a machine');
  });
  it('turns the local agent on from this computer’s row and continues into it once it is online', async () => {
    const { ops, listRoots } = createOps();
    const offRow: RemoteDirectoryPickerMachine = {
      ...machines[0],
      online: false,
      localAgentOff: true,
    };
    const otherOffline: RemoteDirectoryPickerMachine = {
      id: 'machine-old' as MachineId,
      name: 'Old laptop',
      online: false,
      ownership: { kind: 'own' },
    };
    const invoked: string[] = [];
    installIpc((channel) => {
      invoked.push(channel);
      if (channel === 'cli.setAutoStartEnabled') return { ok: true, enabled: true };
      if (channel === 'cli.getState') {
        return {
          phase: 'running',
          desiredState: 'running',
          localAgentEnabled: true,
          updatedAtMs: 0,
          preventSleepEnabled: false,
          startupStage: 'ready',
          runtime: {
            phase: 'running',
            machineId: ownMachineId,
            pid: 1,
            updatedAtMs: 0,
            issues: [],
          },
        };
      }
      throw new Error(`Unexpected ${channel}`);
    });
    const render = (list: RemoteDirectoryPickerMachine[]) =>
      act(async () =>
        root?.render(
          <RemoteDirectoryPicker machines={list} ops={ops} onAdded={vi.fn()} onClose={vi.fn()} />
        )
      );
    try {
      await render([offRow, otherOffline]);
      const rows = Array.from(container!.querySelectorAll('li'));
      expect(rows[0]!.textContent).toContain('Local agent is off');
      expect(rows[0]!.textContent).toContain('Turn on local agent');
      expect(rows[0]!.textContent).toContain('Open settings');
      expect(rows[1]!.textContent).toContain('Offline');
      expect(rows[1]!.textContent).not.toContain('Turn on local agent');

      await act(async () => findMachineButton('Turn on local agent').click());
      expect(invoked).toEqual(['cli.setAutoStartEnabled', 'cli.getState']);
      // Ready, but the list has not caught up yet: nothing is opened early.
      expect(listRoots).not.toHaveBeenCalled();

      await render([{ ...offRow, online: true, localAgentOff: undefined }, otherOffline]);
      expect(listRoots).toHaveBeenCalledWith(ownMachineId);
      expect(container!.textContent).toContain('My Mac');
      expect(container!.textContent).not.toContain('Choose a machine');
    } finally {
      delete (window as unknown as { ipc?: unknown }).ipc;
    }
  });

  it('names this computer only while Run local agent is off', async () => {
    const seen: (string | null)[] = [];
    const reads: string[] = [];
    installIpc((channel) => {
      reads.push(channel);
      return 'machine-this';
    });
    const store = createStore();
    function Probe() {
      seen.push(useLocalAgentOffMachineId());
      return null;
    }
    try {
      store.set(localAgentEnabledAtom, true);
      await act(async () =>
        root?.render(
          <Provider store={store}>
            <Probe />
          </Provider>
        )
      );
      expect(seen.at(-1)).toBeNull();
      expect(reads).toEqual([]);

      await act(async () => store.set(localAgentEnabledAtom, false));
      expect(reads).toEqual(['cli.getDisabledLocalMachineId']);
      expect(seen.at(-1)).toBe('machine-this');

      await act(async () => store.set(localAgentEnabledAtom, true));
      expect(seen.at(-1)).toBeNull();
    } finally {
      delete (window as unknown as { ipc?: unknown }).ipc;
    }
  });

  it('preserves path separator on deep paths, tooltips collapsed breadcrumbs, labels edit/go icons, and clears empty search', async () => {
    const deepPath = '/Users/zoe/Workspaces/customer-platform/src/features/local-project-import';
    const { ops } = createOps();
    ops.listRoots = async () => ({
      ok: true,
      value: { platform: 'darwin', pathSeparator: '/', homeDir: deepPath },
    });
    ops.browseDir = async () => ({
      ok: true,
      value: {
        path: deepPath,
        parentPath: '/Users/zoe/Workspaces/customer-platform/src/features',
        entries: [
          {
            name: 'components',
            absolutePath: `${deepPath}/components`,
            isSymlink: false,
            hidden: false,
          },
        ],
        truncated: false,
      },
    });

    await act(async () =>
      root?.render(
        <RemoteDirectoryPicker
          machines={machines}
          initialMachineId={ownMachineId}
          ops={ops}
          onAdded={vi.fn()}
          onClose={vi.fn()}
        />
      )
    );

    // Collapsed breadcrumb ellipsis carries the hidden prefix path as its tooltip.
    const ellipsis = Array.from(container!.querySelectorAll('span')).find(
      (el) => el.textContent === '…'
    );
    expect(ellipsis?.getAttribute('title')).toBe('/Users/zoe/Workspaces/customer-platform');

    // Footer path keeps the trailing slash on the non-shrinking tail span.
    const footerPath = container!.querySelector<HTMLParagraphElement>(`p[title="${deepPath}"]`);
    expect(footerPath).not.toBeNull();
    const pathSpans = Array.from(footerPath!.querySelectorAll('span')).map((el) => el.textContent);
    expect(pathSpans).toEqual([
      '/Users/zoe/Workspaces/customer-platform/src',
      '/features/local-project-import',
    ]);

    // Icon buttons expose explicit aria-labels matching their titles.
    const editPathBtn = container!.querySelector<HTMLButtonElement>(
      'button[aria-label="Edit path"]'
    );
    expect(editPathBtn).not.toBeNull();
    await act(async () => editPathBtn!.click());
    const goBtn = container!.querySelector<HTMLButtonElement>('button[aria-label="Go"]');
    expect(goBtn).not.toBeNull();

    // Filtering to zero matches offers a one-click Clear button that restores entries.
    const searchInput = container!.querySelector<HTMLInputElement>(
      'input[aria-label="Search folders"]'
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        searchInput,
        'nonexistent'
      );
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container!.textContent).toContain('No folders match');
    const clearBtn = Array.from(container!.querySelectorAll('button')).find(
      (el) => el.textContent === 'Clear'
    );
    expect(clearBtn).toBeDefined();
    await act(async () => clearBtn!.click());
    expect(searchInput.value).toBe('');
    expect(container!.textContent).toContain('components');
  });
});
