// @vitest-environment jsdom
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalProjectId, MachineId } from '@lody/shared';

import {
  getBrowseParentPath,
  type RemoteDirectoryOps,
  type RemoteDirectoryPickerController,
  type RemoteDirectoryPickerMachine,
  useRemoteDirectoryPicker,
} from '../src/components/local-projects/use-remote-directory-picker';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const machineId = 'machine-1' as MachineId;
const registeredProjectId = 'project-1' as LocalProjectId;
const registeredPath = '/home/user/project';

describe('useRemoteDirectoryPicker directory navigation', () => {
  let container: HTMLDivElement;
  let root: Root;
  let controller: RemoteDirectoryPickerController | undefined;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  const ownMachine: RemoteDirectoryPickerMachine = {
    id: machineId,
    name: 'Machine',
    online: true,
    ownership: { kind: 'own' },
    supportsCreateDirectory: true,
  };
  function setup(overrides: Partial<RemoteDirectoryOps> = {}, initialPath?: string) {
    const created: string[] = [];
    const added: string[] = [];
    const onAdded = vi.fn();
    const onClose = vi.fn();
    const ops: RemoteDirectoryOps = {
      listRoots: async () => ({
        ok: true,
        value: { platform: 'linux', pathSeparator: '/', homeDir: '/home/user' },
      }),
      browseDir: async (_id, args) => ({
        ok: true,
        value: {
          path: args.absolutePath ?? '/home/user',
          parentPath: '/home',
          entries: [],
          truncated: false,
        },
      }),
      createDirectory: async (_id, args) => {
        const target = `${args.parentPath}/${args.name}`;
        if (created.includes(target))
          return { ok: false, errorCode: 'already_exists', message: 'Exists' };
        created.push(target);
        return { ok: true, value: { path: target } };
      },
      addProject: async (_id, args) => {
        added.push(args.rootPath);
        return {
          ok: true,
          value: {
            status: 'added',
            localProjectId: registeredProjectId,
            name: 'new',
            rootPath: args.rootPath,
          },
        };
      },
      ...overrides,
    };
    function Probe({ machines }: { machines: RemoteDirectoryPickerMachine[] }) {
      controller = useRemoteDirectoryPicker({
        machines,
        initialMachineId: machineId,
        initialPath,
        ops,
        onAdded,
        onClose,
      });
      return null;
    }
    const render = async (machines = [ownMachine]) => {
      await act(async () =>
        root.render(
          <StrictMode>
            <Probe machines={machines} />
          </StrictMode>
        )
      );
    };
    const nameFolder = async (name = 'new') => {
      await act(async () => controller!.startNewFolder());
      await act(async () => controller!.setFolderName(name));
    };
    return { created, added, onAdded, onClose, render, nameFolder, ops };
  }

  it('does not send creation while offline, unsupported, unauthorized or with an invalid name', async () => {
    const h = setup();
    await h.render();
    await h.nameFolder('../escape');
    await act(async () => controller!.createFolder());
    expect(controller!.createError?.code).toBe('invalid_request');
    await act(async () => controller!.setFolderName('new'));
    for (const patch of [
      { online: false },
      { supportsCreateDirectory: false },
      { ownership: { kind: 'teammate', ownerName: null } },
    ]) {
      await h.render([{ ...ownMachine, ...patch }]);
      await act(async () => controller!.createFolder());
      expect(controller!.canCreateFolder).toBe(false);
      expect(h.created).toEqual([]);
    }
    await h.render();
    await act(async () => controller!.createFolder());
    expect(h.created).toEqual(['/home/user/new']);
  });

  it('serializes same-tick Create and Add attempts until browsing finishes', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = setup();
    const create = h.ops.createDirectory;
    h.ops.createDirectory = async (...args) => {
      await gate;
      return create(...args);
    };
    await h.render();
    await h.nameFolder();
    let pending!: Promise<void>;
    await act(async () => {
      pending = controller!.createFolder();
      void controller!.createFolder();
      void controller!.addCurrentFolder();
    });
    expect(controller!.creating).toBe(true);
    expect(controller!.canAddCurrentFolder).toBe(false);
    await act(async () => {
      release();
      await pending;
    });
    expect(h.created).toEqual(['/home/user/new']);
    expect(h.added).toEqual([]);
    expect(controller!.current?.path).toBe('/home/user/new');
  });

  it.each(['navigate', 'back', 'close'] as const)(
    'ignores creation completion after %s',
    async (action) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const h = setup();
      const create = h.ops.createDirectory;
      h.ops.createDirectory = async (...args) => {
        await gate;
        return create(...args);
      };
      await h.render();
      await h.nameFolder();
      let pending!: Promise<void>;
      await act(async () => {
        pending = controller!.createFolder();
      });
      await act(async () => {
        if (action === 'navigate') controller!.navigate('/elsewhere');
        else controller![action]();
      });
      await act(async () => {
        release();
        await pending;
      });
      expect(h.created).toEqual(['/home/user/new']);
      expect(controller!.current?.path).not.toBe('/home/user/new');
      expect(h.added).toEqual([]);
      if (action === 'navigate') expect(controller!.current?.path).toBe('/elsewhere');
      if (action === 'back') expect(controller!.phase).toBe('machine');
    }
  );

  it('retries browsing the created directory without repeating mkdir after a browse failure', async () => {
    const h = setup();
    const browse = h.ops.browseDir;
    h.ops.browseDir = async (id, args) =>
      args.absolutePath?.endsWith('/new')
        ? { ok: false, errorCode: 'daemon_unavailable', message: 'offline' }
        : browse(id, args);
    await h.render();
    await h.nameFolder();
    await act(async () => controller!.createFolder());
    expect(controller!.current?.path).toBe('/home/user/new');
    expect(controller!.status).toBe('error');
    expect(controller!.newFolderOpen).toBe(false);
    h.ops.browseDir = browse;
    await act(async () => controller!.retry());
    expect(controller!.status).toBe('ready');
    expect(h.created).toEqual(['/home/user/new']);
    expect(h.added).toEqual([]);
  });

  it('browses into an already registered project instead of closing the picker', async () => {
    const onClose = vi.fn();
    const browseDir = vi.fn<RemoteDirectoryOps['browseDir']>(async (_machineId, args) => ({
      ok: true,
      value: {
        path: args.absolutePath ?? '/home/user',
        parentPath: null,
        entries:
          args.absolutePath === registeredPath
            ? []
            : [
                {
                  name: 'project',
                  absolutePath: registeredPath,
                  isSymlink: false,
                  hidden: false,
                  registeredProjectId,
                },
              ],
        truncated: false,
      },
    }));
    const ops: RemoteDirectoryOps = {
      listRoots: async () => ({
        ok: true,
        value: { platform: 'linux', pathSeparator: '/', homeDir: '/home/user' },
      }),
      browseDir,
      createDirectory: async () => ({ ok: false, message: 'Unexpected create' }),
      addProject: async () => {
        throw new Error('Unexpected add');
      },
    };

    function Probe() {
      controller = useRemoteDirectoryPicker({
        machines: [
          {
            id: machineId,
            name: 'Machine',
            online: true,
            ownership: { kind: 'own' },
          },
        ],
        initialMachineId: machineId,
        ops,
        onAdded: vi.fn(),
        onClose,
      });
      return null;
    }

    await act(async () => root.render(<Probe />));

    const registeredEntry = controller?.current?.entries[0];
    expect(registeredEntry?.registeredProjectId).toBe(registeredProjectId);

    await act(async () => {
      if (!registeredEntry) throw new Error('Registered project entry was not loaded');
      controller?.entryClick(registeredEntry);
    });

    expect(browseDir).toHaveBeenLastCalledWith(machineId, { absolutePath: registeredPath });
    expect(controller?.current?.path).toBe(registeredPath);
    expect(onClose).not.toHaveBeenCalled();
  });
  const windowsRoots: RemoteDirectoryOps['listRoots'] = async () => ({
    ok: true,
    value: {
      platform: 'win32',
      pathSeparator: '\\',
      homeDir: 'C:\\Users\\OranL',
      drives: ['C:\\', 'N:\\'],
    },
  });

  it('asks a second time before adding the home folder, but adds a project folder at once', async () => {
    const h = setup({ listRoots: windowsRoots });
    await h.render();
    expect(controller!.current?.path).toBe('C:\\Users\\OranL');
    expect(controller!.isHomeFolder).toBe(true);

    await act(async () => controller!.addCurrentFolder());
    expect(h.added).toEqual([]);
    expect(controller!.homeFolderConfirmPending).toBe(true);

    await act(async () => controller!.navigate('N:\\sync\\Projects'));
    await act(async () => controller!.navigate('c:\\users\\oranl\\'));
    expect(controller!.isHomeFolder).toBe(true);
    expect(controller!.homeFolderConfirmPending).toBe(false);
    await act(async () => controller!.addCurrentFolder());
    expect(h.added).toEqual([]);
    await act(async () => controller!.addCurrentFolder());
    expect(h.added).toEqual(['c:\\users\\oranl\\']);

    const other = setup({ listRoots: windowsRoots });
    await other.render();
    await act(async () => controller!.navigate('N:\\sync\\Projects\\thesis'));
    expect(controller!.isHomeFolder).toBe(false);
    await act(async () => controller!.addCurrentFolder());
    expect(other.added).toEqual(['N:\\sync\\Projects\\thesis']);
  });

  it('opens beside an existing folder and falls back to home when that folder is unreadable', async () => {
    const start = getBrowseParentPath('N:\\sync\\Projects\\thesis');
    expect(start).toBe('N:\\sync\\Projects');
    expect(getBrowseParentPath('C:\\Users')).toBe('C:\\');

    const opened = setup({ listRoots: windowsRoots }, start);
    await opened.render();
    expect(controller!.current?.path).toBe('N:\\sync\\Projects');
    expect(controller!.status).toBe('ready');

    const browse = opened.ops.browseDir;
    const missing = setup(
      {
        listRoots: windowsRoots,
        browseDir: async (id, args) =>
          args.absolutePath === 'N:\\gone'
            ? { ok: false, errorCode: 'path_invalid', message: 'Not found' }
            : browse(id, args),
      },
      'N:\\gone'
    );
    await missing.render();
    expect(controller!.current?.path).toBe('C:\\Users\\OranL');
    expect(controller!.status).toBe('ready');
  });

  it('fuzzy-filters the current folder by name and starts unfiltered in every other folder', async () => {
    const entry = (path: string) => ({
      name: path.split('/').pop()!,
      absolutePath: path,
      isSymlink: false,
      hidden: false,
    });
    const listings: Record<string, string[]> = {
      '/home/user': ['/home/user/Documents', '/home/user/lody-app', '/home/user/loro-repo-rs'],
      '/home/user/lody-app': ['/home/user/lody-app/packages'],
    };
    const h = setup({
      browseDir: async (_id, args) => {
        const path = args.absolutePath ?? '/home/user';
        return {
          ok: true,
          value: {
            path,
            parentPath: '/home',
            entries: (listings[path] ?? []).map(entry),
            truncated: false,
          },
        };
      },
    });
    await h.render();
    const names = () => controller!.visibleEntries.map((e) => e.name);
    expect(names()).toEqual(['Documents', 'lody-app', 'loro-repo-rs']);

    await act(async () => controller!.setEntryQuery('lrr'));
    expect(names()).toEqual(['loro-repo-rs']);
    await act(async () => controller!.setEntryQuery('LO APP'));
    expect(names()).toEqual(['lody-app']);
    await act(async () => controller!.setEntryQuery('zzz'));
    expect(names()).toEqual([]);

    await act(async () => controller!.setEntryQuery('lody'));
    await act(async () => controller!.entryClick(controller!.visibleEntries[0]!));
    expect(controller!.current?.path).toBe('/home/user/lody-app');
    expect(controller!.entryQuery).toBe('');
    expect(names()).toEqual(['packages']);

    await act(async () => controller!.navigate('/home/user'));
    expect(controller!.entryQuery).toBe('');
    expect(names()).toEqual(['Documents', 'lody-app', 'loro-repo-rs']);
  });

  const folder = (path: string) => ({
    name: path.split('/').pop()!,
    absolutePath: path,
    isSymlink: false,
    hidden: false,
  });

  it('adds the selected subfolder, and the open folder once nothing is selected', async () => {
    const h = setup({
      browseDir: async (_id, args) => ({
        ok: true,
        value: {
          path: args.absolutePath!,
          parentPath: '/home',
          entries: args.absolutePath === '/home/user/code' ? [folder('/home/user/code/app')] : [],
          truncated: false,
        },
      }),
    });
    await h.render();
    await act(async () => controller!.navigate('/home/user/code'));
    await act(async () => controller!.selectEntry(controller!.visibleEntries[0]!));
    expect(controller!.current?.path).toBe('/home/user/code');
    expect(controller!.targetPath).toBe('/home/user/code/app');
    await act(async () => controller!.addCurrentFolder());

    await act(async () => controller!.navigate('/home/user/code/app'));
    await act(async () => controller!.navigate('/home/user/code'));
    expect(controller!.selectedEntry).toBeNull();
    await act(async () => controller!.addCurrentFolder());
    expect(h.added).toEqual(['/home/user/code/app', '/home/user/code']);
  });

  it('asks before adding the home folder when it is the selected one', async () => {
    const h = setup({
      browseDir: async (_id, args) => ({
        ok: true,
        value: {
          path: args.absolutePath!,
          parentPath: '/',
          entries: [folder('/home/user')],
          truncated: false,
        },
      }),
    });
    await h.render();
    await act(async () => controller!.navigate('/home'));
    await act(async () => controller!.selectEntry(controller!.visibleEntries[0]!));
    await act(async () => controller!.addCurrentFolder());
    expect(h.added).toEqual([]);
    expect(controller!.homeFolderConfirmPending).toBe(true);
  });

  it('walks back and forward, and drops the forward folders after a new turn', async () => {
    const h = setup();
    await h.render();
    expect(controller!.canGoBack).toBe(false);
    await act(async () => controller!.navigate('/a'));
    await act(async () => controller!.navigate('/a/b'));
    await act(async () => controller!.goBack());
    await act(async () => controller!.goBack());
    expect(controller!.current?.path).toBe('/home/user');
    expect(controller!.canGoBack).toBe(false);
    await act(async () => controller!.goForward());
    expect(controller!.current?.path).toBe('/a');
    await act(async () => controller!.navigate('/c'));
    expect(controller!.canGoForward).toBe(false);
    await act(async () => controller!.goBack());
    expect(controller!.current?.path).toBe('/a');
  });

  it('goes back to the last open folder after one fails, and retries the one that failed', async () => {
    let readable = false;
    const h = setup();
    const browse = h.ops.browseDir;
    h.ops.browseDir = async (id, args) =>
      args.absolutePath === '/locked' && !readable
        ? { ok: false, errorCode: 'path_invalid', message: 'Not found' }
        : browse(id, args);
    await h.render();
    await act(async () => controller!.navigate('/a'));
    await act(async () => controller!.navigate('/locked'));
    expect(controller!.status).toBe('error');
    await act(async () => controller!.goBack());
    expect(controller!.status).toBe('ready');
    expect(controller!.current?.path).toBe('/a');

    await act(async () => controller!.navigate('/locked'));
    readable = true;
    await act(async () => controller!.retry());
    expect(controller!.current?.path).toBe('/locked');
  });

  it('lists the common home folders that exist, even when browsing starts elsewhere', async () => {
    const h = setup(
      {
        browseDir: async (_id, args) => ({
          ok: true,
          value: {
            path: args.absolutePath!,
            parentPath: '/home',
            entries:
              args.absolutePath === '/home/user'
                ? [folder('/home/user/Downloads'), folder('/home/user/Desktop')]
                : [],
            truncated: false,
          },
        }),
      },
      '/srv/work'
    );
    await h.render();
    expect(controller!.current?.path).toBe('/srv/work');
    expect(controller!.homePlaces.map((place) => place.path)).toEqual([
      '/home/user/Desktop',
      '/home/user/Downloads',
    ]);
  });

  it('keeps favorites per machine across openings', async () => {
    localStorage.removeItem('lody-folder-favorites');
    const other: RemoteDirectoryPickerMachine = {
      ...ownMachine,
      id: 'machine-2' as MachineId,
      name: 'Other',
    };
    const h = setup();
    await h.render([ownMachine, other]);
    await act(async () => controller!.toggleFavorite('/srv/work'));
    expect(controller!.isFavorite('/srv/work/')).toBe(true);
    await act(async () => controller!.selectMachine(other.id));
    expect(controller!.favorites).toEqual([]);

    await act(async () => root.unmount());
    root = createRoot(container);
    await h.render([ownMachine, other]);
    expect(controller!.favorites).toEqual(['/srv/work']);
    await act(async () => controller!.toggleFavorite('/srv/work/'));
    expect(controller!.favorites).toEqual([]);
  });
});
