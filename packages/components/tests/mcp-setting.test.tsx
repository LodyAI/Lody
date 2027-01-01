// @vitest-environment jsdom
import { QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { createLodyQueryClient } from '../src/lib/query-client';
import { toastManager } from '../src/lib/toast';
import { createStore, Provider } from 'jotai';
import {
  getOfficialMcpTemplates,
  getMachineRoomId,
  type MachineId,
  type MachineMeta,
  type McpServerId,
  type WorkspaceMcpServerMeta,
} from '@lody/shared';
import { machineMetaCacheAtom } from '../src/atoms/doc-meta';
import type { WorkspaceRuntime } from '../src/atoms/runtime';
import { localProbeResultAtom } from '../src/atoms/local-probe';
import { Tooltip } from '@lody/ui/tooltip';
import { McpSetting } from '../src/components/settings/mcp-setting';
import { McpConnectionForm } from '../src/components/settings/mcp-connection-form';
import { SettingsPaneHeaderProvider } from '../src/components/settings/settings-page-header';
import {
  deriveMcpAvailability,
  deriveMcpLocalState,
  mcpRemoteSignInCommand,
  summarizeMcpSelection,
  MCP_AVAILABILITY_FRESH_MS,
} from '../src/components/settings/mcp-row-state';
import {
  betaMcpIntegrationsBetaEnabledAtom,
  currentWorkspaceSlugAtom,
  developerModeEnabledAtom,
  settingsSelectedMachineIdAtom,
  userAtom,
} from '../src/atoms';
import { useOpenSettings } from '../src/hooks/use-open-settings';
import { initI18n } from '../src/i18n';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const catalog = vi.hoisted(() => ({
  servers: Array<WorkspaceMcpServerMeta>(),
  upsert: vi.fn<(entry: WorkspaceMcpServerMeta) => Promise<void>>(),
  machineDefaults: new Map<string, McpServerId[]>(),
  requestLocalMcpTools: vi.fn<WorkspaceRuntime['requestLocalMcpTools']>(),
  requestLocalMcpAuthentication: vi.fn<WorkspaceRuntime['requestLocalMcpAuthentication']>(
    async () => ({ type: 'mcp/authentication', status: 'unknown', hasCredentials: false })
  ),
  openExternal: vi.fn(async () => true),
  /** Machines whose Flock reports every current entry as ready with one tool. */
  readyMachines: new Set<string>(),
}));
vi.mock('../src/lib/native-browser', () => ({ openExternalUrl: catalog.openExternal }));
vi.mock('../src/atoms/runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/atoms/runtime')>();
  const { atom } = await import('jotai');
  const shared = await import('@lody/shared');
  return {
    ...actual,
    activeWorkspaceRuntimeAtom: atom({
      workspaceId: 'workspace-1' as import('@lody/shared').WorkspaceId,
      requestLocalMcpTools: catalog.requestLocalMcpTools,
      requestLocalMcpAuthentication: catalog.requestLocalMcpAuthentication,
      writer: {
        flockRowPut: async (docId: string, key: readonly unknown[], value: unknown) => {
          const parsed = shared.parseMachineFlockDocId(docId);
          if (parsed && key[0] === 'mcpDefault') {
            const normalized = shared.normalizeMcpDefaultSelection(value);
            if (normalized) {
              catalog.machineDefaults = new Map(catalog.machineDefaults).set(parsed.machineId, [
                ...normalized.ids,
              ]);
            }
          }
        },
        flockRowDelete: async () => {},
      },
      repo: {
        openFlockDoc: async () => ({ syncOnce: async () => {} }),
      },
    } as unknown as WorkspaceRuntime),
  };
});
vi.mock('../src/hooks/use-workspace-mcp-catalog', () => ({
  useWorkspaceMcpCatalog: () => ({ servers: catalog.servers, synced: true }),
  useWorkspaceMcpCatalogActions: () => ({
    upsert: catalog.upsert,
    remove: vi.fn(),
  }),
}));
vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => false }));
vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-router')>()),
  useRouter: () => ({ navigate: vi.fn() }),
}));

/** Opens a row's tool popover from its "N tools" trigger. */
function openTools(scope: ParentNode, label: string) {
  const trigger = [...scope.querySelectorAll('button')].find(
    (button) => button.textContent?.trim() === label
  );
  if (!trigger) throw new Error(`Missing ${label}`);
  trigger.click();
}
vi.mock('../src/hooks/use-machine-flock-rows', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/hooks/use-machine-flock-rows')>();
  const shared = await import('@lody/shared');
  const buildRows = (machineIds: readonly string[]) =>
    new Map(
      machineIds.map((machineId) => {
        const rows: Record<string, unknown> = {};
        if (catalog.readyMachines.has(machineId)) {
          for (const server of catalog.servers) {
            const key = shared.machineFlockKeys.mcpReadiness(server.id);
            rows[shared.serializeMachineFlockKey(key)] = {
              key,
              value: {
                v: 1,
                fingerprint: shared.mcpConnectionFingerprint(server.connection),
                state: 'ready',
                toolCount: 1,
                observedAt: shared.getServerNow(),
              },
            };
          }
        }
        const defaultIds = catalog.machineDefaults.get(machineId);
        if (defaultIds !== undefined) {
          const key = shared.machineFlockKeys.mcpDefault();
          rows[shared.serializeMachineFlockKey(key)] = {
            key,
            value: { ids: [...defaultIds] },
          };
        }
        return [machineId, rows];
      })
    );
  return {
    ...actual,
    useMachineFlockRowsByMachineIds: (machineIds: readonly string[]) => buildRows(machineIds),
    useMachineFlockRowsByMachineIdsState: (machineIds: readonly string[]) => ({
      rowsByMachineId: buildRows(machineIds),
      remoteSyncedMachineIds: new Set(machineIds),
      localLoadedMachineIds: new Set(machineIds),
      localFailedMachineIds: new Set(),
    }),
  };
});

it.each(['tools', 'empty', 'error'])(
  'only connects the reviewed entry after Save and shows the %s result',
  async (outcome) => {
    await initI18n('en');
    const probes: WorkspaceMcpServerMeta[] = [];
    catalog.servers = [
      {
        id: 'test' as McpServerId,
        name: 'Files',
        transport: 'stdio',
        connection: { transport: 'stdio', command: 'synthetic' },
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    let finishSave: () => void = () => {
      throw new Error('Save was not started');
    };
    let durable = false;
    catalog.upsert.mockImplementation(
      (entry: WorkspaceMcpServerMeta) =>
        new Promise<void>((resolve) => {
          finishSave = () => {
            catalog.servers = [entry];
            durable = true;
            resolve();
          };
        })
    );
    const store = createStore();
    store.set(userAtom, { id: 'owner', email: 'owner@example.test', name: 'Owner' });
    store.set(localProbeResultAtom, { ok: true, machineId: 'local' });
    catalog.requestLocalMcpTools.mockImplementation(async (_machineId, server) => {
      probes.push(server);
      if (durable && outcome === 'error') throw new Error('Connection failed');
      return {
        type: 'mcp/tools',
        tools:
          durable && outcome === 'empty'
            ? []
            : [
                {
                  name: durable ? 'saved_tool' : 'existing_tool',
                  description: 'Tool description',
                },
              ],
      };
    });
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <Provider store={store}>
            <Tooltip.Provider>
              <McpSetting />
            </Tooltip.Provider>
          </Provider>
        )
      );
      expect(probes).toEqual([]);
      await act(async () => {
        const discover = [...container.querySelectorAll('button')].find((button) =>
          button.textContent?.includes('Check connection')
        );
        if (!discover) throw new Error('Missing Check connection button');
        discover.click();
      });
      expect(probes.map((server) => server.connection)).toEqual([
        { transport: 'stdio', command: 'synthetic' },
      ]);
      expect(container.textContent).not.toContain('existing_tool');
      await act(async () => openTools(container, '1 tool'));
      expect(document.body.textContent).toContain('existing_tool');
      probes.length = 0;
      catalog.servers = [
        ...catalog.servers,
        {
          ...catalog.servers[0],
          id: 'unreviewed' as McpServerId,
          name: 'Unreviewed',
          transport: 'stdio',
          connection: { transport: 'stdio', command: 'untrusted-command' },
          createdAt: 1,
          updatedAt: 2,
        },
      ];
      await act(async () =>
        root.render(
          <Provider store={store}>
            <Tooltip.Provider>
              <McpSetting />
            </Tooltip.Provider>
          </Provider>
        )
      );
      expect(probes).toEqual([]);
      await act(async () => {
        const edit = [...container.querySelectorAll('button')].find((button) =>
          button.textContent?.includes('Files')
        );
        if (!edit) throw new Error('Missing edit button');
        edit.click();
      });
      await act(async () => {
        const save = document.querySelector<HTMLButtonElement>('button[type="submit"]');
        if (!save) throw new Error('Missing Save button');
        save.click();
      });
      expect(probes).toEqual([]);
      expect(container.textContent).not.toContain('saved_tool');
      await act(async () => finishSave());
      expect(probes.map((server) => server.connection)).toEqual([
        { transport: 'stdio', command: 'synthetic' },
      ]);
      if (outcome === 'tools') {
        await act(async () => openTools(container, '1 tool'));
        const list = document.querySelector('[aria-label="Available tools"]');
        expect(list?.textContent).toContain('saved_tool');
        expect(list?.textContent).toContain('Tool description');
      }
      if (outcome === 'empty') {
        await act(async () => openTools(container, '0 tools'));
        expect(document.body.textContent).toContain('No tools found');
      }
      if (outcome === 'error') expect(container.textContent).toContain('Retry');
      expect(
        [...document.querySelectorAll('[role="dialog"]')].some((dialog) =>
          dialog.textContent?.includes('Save configuration')
        )
      ).toBe(false);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  }
);

it.each(['cancel', 'close-before-ready', 'manual'] as const)(
  'keeps credentials local and makes authorization explicit (%s)',
  async (scenario) => {
    await initI18n('en');
    catalog.openExternal.mockClear();
    catalog.servers = [
      {
        id: 'remote' as McpServerId,
        name: 'Synthetic remote',
        transport: 'http',
        connection: { transport: 'http', url: 'https://resource.example/mcp' },
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    const sharedWrites: WorkspaceMcpServerMeta[] = [];
    let privateToken: string | undefined;
    let activeAttempt: string | undefined;
    const pending =
      Promise.withResolvers<
        Awaited<ReturnType<WorkspaceRuntime['requestLocalMcpAuthentication']>>
      >();
    catalog.upsert.mockImplementation(async (entry) => {
      sharedWrites.push(entry);
      catalog.servers = [entry];
    });
    catalog.requestLocalMcpTools.mockImplementation(async () => ({
      type: 'mcp/tools',
      tools: privateToken ? [{ name: 'private_tool' }] : [],
    }));
    catalog.requestLocalMcpAuthentication.mockImplementation(async (_machine, request) => {
      if (request.action === 'configure') {
        privateToken = request.authentication?.bearerToken;
        return { type: 'mcp/authentication', status: 'authorized', hasCredentials: true };
      }
      if (request.action === 'authorize') {
        activeAttempt = 'synthetic-attempt';
        if (scenario === 'close-before-ready') return pending.promise;
        return {
          type: 'mcp/authentication',
          status: 'waiting',
          hasCredentials: false,
          attemptId: activeAttempt,
          authorizationUrl: 'https://issuer.example/authorize?state=synthetic',
        };
      }
      if (request.action === 'cancel' && request.attemptId === activeAttempt)
        activeAttempt = undefined;
      return {
        type: 'mcp/authentication',
        status: 'required',
        hasCredentials: false,
        reason: 'oauth_required',
      };
    });
    const store = createStore();
    store.set(userAtom, { id: 'owner', email: 'owner@example.test', name: 'Owner' });
    store.set(localProbeResultAtom, { ok: true, machineId: 'local' });
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    /** The editor's own controls; the row behind it may offer the same words. */
    const button = (label: string) => {
      const found = [...document.querySelectorAll('[role="dialog"] button')].find(
        (item): item is HTMLButtonElement => item.textContent === label
      );
      if (!found) throw new Error(`Missing ${label}`);
      return found;
    };
    try {
      await act(async () =>
        root.render(
          <Provider store={store}>
            <Tooltip.Provider>
              <McpSetting />
            </Tooltip.Provider>
          </Provider>
        )
      );
      expect(catalog.openExternal).not.toHaveBeenCalled();
      await act(async () =>
        document.querySelector<HTMLButtonElement>('button[aria-label="Edit"]')?.click()
      );
      expect(catalog.openExternal).not.toHaveBeenCalled();
      if (scenario === 'manual') {
        // An existing entry leads with this machine; its shared configuration is folded.
        expect(document.querySelector('input[id$="-url"]')).toBeNull();
        await act(async () => button('Shared configuration (all machines)').click());
        await act(async () => button('Manual credentials').click());
        const input = document.querySelector<HTMLInputElement>('input[id$="-token"]');
        if (!input) throw new Error('Missing token input');
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(
            input,
            'synthetic-private-token'
          );
          input.dispatchEvent(new Event('input', { bubbles: true }));
        });
        expect(button('Authorize').disabled).toBe(true);
        await act(async () => button('Save configuration').click());
        expect(privateToken).toBe('synthetic-private-token');
        await act(async () => openTools(container, '1 tool'));
        expect(document.body.textContent).toContain('private_tool');
        expect(catalog.openExternal).not.toHaveBeenCalled();
        await act(async () =>
          document.querySelector<HTMLButtonElement>('button[aria-label="Edit"]')?.click()
        );
        await act(async () => button('Shared configuration (all machines)').click());
        const url = document.querySelector<HTMLInputElement>('input[id$="-url"]');
        if (!url) throw new Error('Missing MCP URL input');
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(
            url,
            'https://anonymous.example/mcp'
          );
          url.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await act(async () => button('Save configuration').click());
        expect(sharedWrites.at(-1)?.connection).toEqual({
          transport: 'http',
          url: 'https://anonymous.example/mcp',
        });
      } else {
        await act(async () => button('Authorize').click());
        if (scenario === 'cancel') {
          expect(catalog.openExternal).toHaveBeenCalledWith(
            'https://issuer.example/authorize?state=synthetic'
          );
          await act(async () => button('Cancel').click());
        } else {
          await act(async () => button('Close').click());
          await act(async () =>
            pending.resolve({
              type: 'mcp/authentication',
              status: 'waiting',
              hasCredentials: false,
              attemptId: 'synthetic-attempt',
              authorizationUrl: 'https://issuer.example/authorize?state=synthetic',
            })
          );
          expect(catalog.openExternal).not.toHaveBeenCalled();
        }
        expect(activeAttempt).toBeUndefined();
      }
      expect(sharedWrites[0]?.connection).toEqual({
        transport: 'http',
        url: 'https://resource.example/mcp',
        authentication: 'local',
      });
      expect(JSON.stringify(sharedWrites)).not.toContain('synthetic-private-token');
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  }
);

it('adds an official sign-in service from its card and finishes a remote browser sign-in', async () => {
  await initI18n('en');
  catalog.openExternal.mockClear();
  catalog.servers = [];
  catalog.readyMachines = new Set(['server-box']);
  const sharedWrites: WorkspaceMcpServerMeta[] = [];
  const requests: string[] = [];
  let signedIn = false;
  catalog.upsert.mockImplementation(async (entry) => {
    sharedWrites.push(entry);
    catalog.servers = [entry];
  });
  catalog.requestLocalMcpTools.mockImplementation(async () => ({
    type: 'mcp/tools',
    tools: signedIn ? [{ name: 'list_issues' }] : [],
  }));
  catalog.requestLocalMcpAuthentication.mockImplementation(async (_machine, request) => {
    requests.push(request.action);
    if (request.action === 'authorize')
      return {
        type: 'mcp/authentication',
        status: 'waiting',
        hasCredentials: false,
        attemptId: 'attempt-1',
        authorizationUrl: 'https://issuer.example/authorize?state=s1',
      };
    if (request.action === 'complete') {
      if (request.attemptId !== 'attempt-1' || !request.callbackUrl?.includes('state=s1'))
        return {
          type: 'mcp/authentication',
          status: 'error',
          hasCredentials: false,
          reason: 'oauth_required',
        };
      signedIn = true;
      return {
        type: 'mcp/authentication',
        status: 'authorized',
        hasCredentials: true,
        mode: 'oauth',
      };
    }
    return signedIn
      ? { type: 'mcp/authentication', status: 'waiting', hasCredentials: false }
      : {
          type: 'mcp/authentication',
          status: 'required',
          hasCredentials: false,
          reason: 'oauth_required',
        };
  });
  const store = createStore();
  store.set(userAtom, { id: 'owner', email: 'owner@example.test', name: 'Owner' });
  store.set(localProbeResultAtom, { ok: true, machineId: 'local' });
  store.set(machineMetaCacheAtom, {
    [getMachineRoomId('local' as MachineId)]: {
      id: 'local',
      name: 'Laptop',
      ownerUserId: 'owner',
      protocolCapabilities: { mcpLocalAuthentication: 2 },
    },
    [getMachineRoomId('server-box' as MachineId)]: {
      id: 'server-box',
      name: 'Build server',
      ownerUserId: 'owner',
    },
    [getMachineRoomId('idle-box' as MachineId)]: {
      id: 'idle-box',
      name: 'Idle box',
      ownerUserId: 'owner',
    },
    [getMachineRoomId('teammate' as MachineId)]: {
      id: 'teammate',
      name: 'Teammate laptop',
      ownerUserId: 'someone-else',
    },
  } as unknown as Record<string, MachineMeta>);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const button = (label: string, scope: ParentNode = document) => {
    const found = [...scope.querySelectorAll('button')].find((item) => item.textContent === label);
    if (!found) throw new Error(`Missing ${label}`);
    return found;
  };
  const card = () => {
    const found = document.querySelector('[data-testid="mcp-official-linear"]');
    if (!found) throw new Error('Missing Linear card');
    return found;
  };
  try {
    await act(async () =>
      root.render(
        <Provider store={store}>
          <Tooltip.Provider>
            <McpSetting />
          </Tooltip.Provider>
        </Provider>
      )
    );
    expect(container.querySelector('[data-testid="mcp-official-catalog"]')).toBeNull();
    await act(async () => button('Add server', container).click());
    expect(document.querySelectorAll('[data-testid^="mcp-official-"][data-added]')).toHaveLength(
      getOfficialMcpTemplates().length
    );
    expect(document.querySelector('[data-testid="mcp-official-google-analytics"]')).toBeNull();
    await act(async () => button('Add', card()).click());
    const dialog = document.querySelector('[role="dialog"]');
    if (!dialog) throw new Error('Missing editor');
    const defaultSwitch = dialog.querySelector<HTMLElement>('[role="switch"]');
    if (!defaultSwitch) throw new Error('Missing default switch');
    expect(defaultSwitch.getAttribute('aria-checked')).toBe('false');
    await act(async () => defaultSwitch.click());
    await act(async () => {
      const save = document.querySelector<HTMLButtonElement>('button[type="submit"]');
      if (!save) throw new Error('Missing Save button');
      save.click();
    });
    expect(sharedWrites).toHaveLength(1);
    expect(sharedWrites[0]).toMatchObject({
      name: 'Linear',
      enabledByDefault: false,
      connection: { transport: 'http', url: 'https://mcp.linear.app/mcp', authentication: 'local' },
    });
    expect(catalog.machineDefaults.get('local')).toEqual([sharedWrites[0]!.id]);
    expect(catalog.machineDefaults.get('server-box')).toBeUndefined();
    expect(catalog.openExternal).not.toHaveBeenCalled();
    await act(async () => button('Authorize', dialog).click());
    expect(catalog.openExternal).toHaveBeenCalledWith('https://issuer.example/authorize?state=s1');
    expect(container.textContent).toContain('Waiting for sign-in');

    const pasted = document.querySelector<HTMLInputElement>('input[id$="-callback"]');
    if (!pasted) throw new Error('Missing callback field');
    const type = async (value: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(
          pasted,
          value
        );
        pasted.dispatchEvent(new Event('input', { bubbles: true }));
      });
    await type('http://127.0.0.1:41234/callback?code=c&state=other');
    await act(async () => button('Finish sign-in', dialog).click());
    expect(document.body.textContent).toContain('not this sign-in');
    await type('http://127.0.0.1:41234/callback?code=c&state=s1');
    await act(async () => button('Finish sign-in', dialog).click());
    expect(requests.filter((action) => action === 'complete')).toHaveLength(2);
    await act(async () => button('Close').click());

    expect(container.textContent).toContain('1 tool');
    // The page reads one machine at a time. On this laptop the row shows the
    // tool listing just made, with this machine's actions.
    const here = () =>
      [...container.querySelectorAll('[data-mcp-here]')].map((item) => [
        item.getAttribute('data-machine-id'),
        item.getAttribute('data-mcp-here'),
        item.textContent,
      ]);
    const context = () =>
      container
        .querySelector('[data-mcp-machine-context]')
        ?.getAttribute('data-mcp-machine-context');
    expect(context()).toBe('local');
    expect(here()).toEqual([['local', 'available', 'Available']]);
    /** A machine pill; the selected one also says when that machine is offline. */
    const pill = (label: string) => {
      const found = [...container.querySelectorAll('button[data-pill]')].find((item) =>
        item.textContent?.startsWith(label)
      );
      if (!found) throw new Error(`Missing ${label}`);
      return found as HTMLButtonElement;
    };
    expect(pill('Laptop (this machine)')).toBeTruthy();
    // The build server listed the tools itself, so its count is its own; the
    // laptop's tool button and sign-in never show on its row.
    await act(async () => pill('Build server').click());
    expect(context()).toBe('server-box');
    expect(here()).toEqual([['server-box', 'available', 'Available · 1 tool']]);
    expect(container.querySelector('[data-mcp-here] ~ *')).toBeNull();
    expect([...container.querySelectorAll('button')].map((item) => item.textContent)).not.toContain(
      '1 tool'
    );
    // The idle box reports nothing: it reads as unknown, never as failed, and
    // the sign-in just made on the laptop lends it nothing.
    await act(async () => pill('Idle box').click());
    expect(here()).toEqual([['idle-box', 'not_reported', 'Can’t confirm yet']]);
    expect([...container.querySelectorAll('button')].map((item) => item.textContent)).not.toContain(
      'Authorize'
    );
    // Its detail leads with the idle box, explains why in words, and keeps the
    // laptop (and its sign-in) folded among the other machines.
    await act(async () =>
      document.querySelector<HTMLButtonElement>('button[aria-label="Edit"]')?.click()
    );
    const current = document.querySelector('[data-mcp-current-machine]');
    expect(current?.getAttribute('data-mcp-current-machine')).toBe('idle-box');
    expect(current?.textContent).toContain('Can’t confirm yet whether Idle box can use Linear');
    expect(current?.querySelector('[data-mcp-remote-sign-in="none"]')?.textContent).toContain(
      'signing in on Laptop does not make it available on Idle box'
    );
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain('Finish sign-in');
    await act(async () => button('Close').click());
    // Back on the laptop, its own state and action return unchanged.
    await act(async () => pill('Laptop (this machine)').click());
    expect(here()).toEqual([['local', 'available', 'Available']]);
    expect(button('1 tool', container)).toBeTruthy();
    expect(JSON.stringify(sharedWrites)).not.toContain('state=s1');
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    catalog.readyMachines = new Set();
  }
});

it('puts what an official service needs first: the token, or sign-in', async () => {
  await initI18n('en');
  catalog.servers = [];
  catalog.readyMachines = new Set();
  catalog.requestLocalMcpAuthentication.mockImplementation(async () => ({
    type: 'mcp/authentication',
    status: 'unknown',
    hasCredentials: false,
  }));
  const store = createStore();
  store.set(userAtom, { id: 'owner', email: 'owner@example.test', name: 'Owner' });
  store.set(localProbeResultAtom, { ok: true, machineId: 'local' });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const open = async (templateId: string) => {
    const addServer = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Add server'
    );
    await act(async () => addServer?.click());
    const card = document.querySelector(`[data-testid="mcp-official-${templateId}"]`);
    const add = [...(card?.querySelectorAll('button') ?? [])].find(
      (button) => button.textContent === 'Add'
    );
    if (!add) throw new Error(`Missing Add on ${templateId}`);
    await act(async () => add.click());
    const dialog = document.querySelector('[role="dialog"]');
    if (!dialog) throw new Error('Missing editor');
    return dialog;
  };
  const close = async (dialog: Element) => {
    const button = [...dialog.querySelectorAll('button')].find(
      (item) => item.textContent === 'Close'
    );
    await act(async () => button?.click());
  };
  try {
    await act(async () =>
      root.render(
        <Provider store={store}>
          <Tooltip.Provider>
            <McpSetting />
          </Tooltip.Provider>
        </Provider>
      )
    );
    const addServer = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Add server'
    );
    await act(async () => addServer?.click());
    const customTab = [...document.querySelectorAll('[role="tab"]')].find(
      (tab) => tab.textContent === 'Custom'
    ) as HTMLElement | undefined;
    if (!customTab) throw new Error('Missing Custom tab');
    await act(async () => customTab.click());
    const picker = document.querySelector('[role="dialog"]');
    expect(picker?.querySelector('[data-testid="mcp-official-catalog"]')).toBeNull();
    expect(picker?.textContent).toContain('Server name');
    expect(picker?.querySelector('textarea')).not.toBeNull();
    if (picker) await close(picker);

    const github = await open('github');
    const githubText = github.textContent ?? '';
    expect(githubText.indexOf('Server name')).toBeLessThan(githubText.indexOf('Access token'));
    expect(githubText.indexOf('Access token')).toBeLessThan(githubText.indexOf('URL'));
    expect(github.querySelectorAll('input[type="password"]')).toHaveLength(1);
    expect(githubText).toContain('Work with repositories, issues and pull requests on GitHub.');
    expect(github.querySelector('textarea')).toBeNull();
    expect(githubText).toContain('Other request headers (advanced)');
    catalog.openExternal.mockClear();
    const guide = [...github.querySelectorAll('button')].find(
      (button) => button.textContent === 'Official guide'
    );
    await act(async () => guide?.click());
    expect(catalog.openExternal).toHaveBeenCalledWith(
      'https://github.com/github/github-mcp-server'
    );
    expect(githubText).not.toContain('Manual credentials');
    // Saving closes the form at once; a failure brings it back as it was typed.
    const upload = Promise.withResolvers<void>();
    catalog.upsert.mockImplementationOnce(() => upload.promise);
    const nameInput = github.querySelector<HTMLInputElement>('input[id$="-name"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        nameInput,
        'GitHub work'
      );
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const addToast = vi.spyOn(toastManager, 'add');
    await act(async () =>
      github
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    );
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => upload.reject(new Error('storage unavailable')));
    const failure = addToast.mock.lastCall?.[0];
    addToast.mockRestore();
    await act(async () => failure?.actionProps?.onClick?.({} as never));
    const reopened = document.querySelector('[role="dialog"]')!;
    expect(reopened.textContent).toContain('storage unavailable');
    expect(reopened.querySelector<HTMLInputElement>('input[id$="-name"]')?.value).toBe(
      'GitHub work'
    );
    await close(reopened);

    const linear = await open('linear');
    const text = linear.textContent ?? '';
    const signIn = text.indexOf('Each machine that runs it then signs in once');
    expect(signIn).toBeGreaterThan(text.indexOf('Server name'));
    expect(signIn).toBeLessThan(text.indexOf('URL'));
    expect(text).not.toContain('Access token');
    expect(text).toContain('Manual credentials (advanced)');
    await close(linear);

    // Beta integrations stay hidden unless both Developer mode and the Beta switch are enabled.
    const openIntegrations = async () => {
      const btn = [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'Add server'
      );
      await act(async () => btn?.click());
      const dialog = document.querySelector('[role="dialog"]');
      if (!dialog) throw new Error('Missing integrations dialog');
      return dialog;
    };
    const defaultPicker = await openIntegrations();
    expect(
      defaultPicker.querySelector('[data-testid="mcp-official-google-analytics"]')
    ).toBeNull();
    await close(defaultPicker);

    await act(async () => store.set(developerModeEnabledAtom, true));
    const devOnlyPicker = await openIntegrations();
    expect(
      devOnlyPicker.querySelector('[data-testid="mcp-official-google-analytics"]')
    ).toBeNull();
    await close(devOnlyPicker);

    await act(async () => store.set(betaMcpIntegrationsBetaEnabledAtom, true));
    const ga = await open('google-analytics');
    const gaText = ga.textContent ?? '';
    const gaSignIn = gaText.indexOf('Each machine that runs it then signs in once');
    expect(gaSignIn).toBeGreaterThan(gaText.indexOf('Server name'));
    expect(gaSignIn).toBeLessThan(gaText.indexOf('URL'));
    expect(gaText).toContain(
      'Query Google Analytics 4 traffic, channels, UTM attribution and reports.'
    );
    expect(gaText).not.toContain('Access token');
    catalog.openExternal.mockClear();
    const gaGuide = [...ga.querySelectorAll('button')].find(
      (button) => button.textContent === 'Official guide'
    );
    await act(async () => gaGuide?.click());
    expect(catalog.openExternal).toHaveBeenCalledWith('https://ga-mcp.lody.ai');
    expect(ga.querySelector<HTMLInputElement>('input[id$="-url"]')?.value).toBe(
      'https://ga-mcp.lody.ai/mcp'
    );
  } finally {
    await act(async () => root.unmount());
    container.remove();
    localStorage.clear();
    vi.unstubAllGlobals();
  }
});

it('trusts what this window saw over an older observation from the machine', () => {
  const observed = (state: 'ready' | 'authorization_required') => ({
    v: 1 as const,
    fingerprint: 'f',
    state,
    ...(state === 'ready' ? { toolCount: 4 } : {}),
    observedAt: 1,
  });
  const signedIn = {
    type: 'mcp/authentication' as const,
    status: 'authorized' as const,
    hasCredentials: true,
    mode: 'oauth' as const,
  };
  const stale = deriveMcpLocalState({
    authentication: signedIn,
    observed: observed('authorization_required'),
  });
  expect(stale).toEqual({ kind: 'unchecked' });
  expect(
    deriveMcpAvailability({
      online: 'online',
      viewerOwnsMachine: true,
      local: stale,
      authentication: signedIn,
      observed: observed('authorization_required'),
      now: 1,
    })
  ).toBe('signed_in');
  expect(deriveMcpLocalState({ observed: observed('authorization_required') })).toEqual({
    kind: 'authorization_required',
  });
  expect(deriveMcpLocalState({ observed: observed('ready') })).toEqual({
    kind: 'ready',
    toolCount: 4,
  });
  expect(
    deriveMcpLocalState({
      probe: { status: 'error' },
      authentication: { ...signedIn, status: 'required', hasCredentials: false, reason: 'expired' },
    })
  ).toEqual({ kind: 'authorization_required' });
  expect(deriveMcpLocalState({ probe: { status: 'error' }, authentication: signedIn })).toEqual({
    kind: 'failed',
  });
});

it('shows a service as available on a machine only after that machine recently listed its tools', () => {
  const now = 10 * MCP_AVAILABILITY_FRESH_MS;
  const capable = { protocolCapabilities: { mcpToolDiscovery: 1, mcpLocalAuthentication: 2 } };
  const observed = (
    state: 'ready' | 'authorized' | 'authorization_required' | 'unavailable',
    age = 0
  ) => ({ v: 1 as const, fingerprint: 'f', state, toolCount: 3, observedAt: now - age });
  const on = (input: Partial<Parameters<typeof deriveMcpAvailability>[0]>) =>
    deriveMcpAvailability({
      online: 'online',
      viewerOwnsMachine: true,
      machine: capable,
      now,
      ...input,
    });

  // Mac listed the tools a minute ago; Tonbo has never signed in; a third machine is offline.
  expect(on({ observed: observed('ready', 60_000) })).toBe('available');
  expect(on({ observed: observed('authorization_required') })).toBe('needs_sign_in');
  expect(on({ online: 'offline', observed: observed('ready') })).toBe('offline');
  // Credentials alone, an old listing, or no report never read as available.
  expect(on({ observed: observed('authorized') })).toBe('signed_in');
  expect(on({ observed: observed('ready', MCP_AVAILABILITY_FRESH_MS + 1) })).toBe('stale');
  expect(on({})).toBe('unchecked');
  // A daemon that publishes no MCP observations (today's Rust daemon) is
  // unknown, not unsupported, whatever this window's own machine holds.
  expect(on({ machine: { protocolCapabilities: { schedules: 3 } } })).toBe('not_reported');
  expect(
    on({
      machine: { protocolCapabilities: { schedules: 3 } },
      authentication: {
        type: 'mcp/authentication',
        status: 'required',
        hasCredentials: false,
        reason: 'oauth_required',
      },
    })
  ).toBe('not_reported');
  expect(on({ observed: observed('unavailable') })).toBe('connection_failed');
  // Another account's machine never lends its sign-in to this viewer.
  expect(on({ viewerOwnsMachine: false, observed: observed('ready') })).toBe('identity_unverified');
  // This window's own failed check with an expired sign-in says so, ahead of an older "ready".
  expect(
    on({
      local: { kind: 'authorization_required' },
      authentication: {
        type: 'mcp/authentication',
        status: 'required',
        hasCredentials: false,
        reason: 'expired',
      },
      observed: observed('ready'),
    })
  ).toBe('expired');

  const servers = [
    { id: 'posthog', name: 'PostHog' },
    { id: 'linear', name: 'Linear' },
    { id: 'notion', name: 'Notion' },
    { id: 'context7', name: 'Context7' },
  ];
  const summary = summarizeMcpSelection(
    servers,
    ['posthog', 'linear', 'notion', 'context7'],
    new Map([
      ['posthog', 'needs_sign_in'],
      ['linear', 'available'],
      ['notion', 'unchecked'],
      ['context7', 'not_reported'],
    ])
  );
  // A checkbox is not a load: one known available, one with evidence it will not
  // mount, and an unknown one that neither counts nor blocks.
  expect(summary).toEqual({
    selectedCount: 4,
    availableCount: 1,
    issues: [{ serverId: 'posthog', serverName: 'PostHog', state: 'needs_sign_in' }],
    unknownCount: 2,
  });
  // Nothing known is "unknown", never "failed".
  expect(
    summarizeMcpSelection(
      servers,
      ['notion', 'context7'],
      new Map([
        ['notion', 'unchecked'],
        ['context7', 'not_reported'],
      ])
    )
  ).toEqual({ selectedCount: 2, availableCount: 0, issues: [], unknownCount: 2 });
});

it('opened from a session on Tonbo, reads Tonbo first and offers each other machine only a sign-in its own Lody accepts', async () => {
  await initI18n('en');
  const serverId = '3f1c2a9e-7b6d-4c1e-9a0b-5d2e8f4c6a71' as McpServerId;
  catalog.servers = [
    {
      id: serverId,
      name: 'Issues',
      transport: 'http',
      connection: {
        transport: 'http',
        url: 'https://mcp.issues.example/mcp',
        authentication: 'local',
      },
      createdAt: 1,
      updatedAt: 1,
    },
  ];
  catalog.readyMachines = new Set();
  // The laptop is signed in; that sign-in lives in the laptop's vault only.
  catalog.requestLocalMcpAuthentication.mockImplementation(async () => ({
    type: 'mcp/authentication',
    status: 'authorized',
    hasCredentials: true,
    mode: 'oauth',
  }));
  const store = createStore();
  store.set(userAtom, { id: 'owner', email: 'owner@example.test', name: 'Owner' });
  store.set(localProbeResultAtom, { ok: true, machineId: 'local' });
  const node = { mcpToolDiscovery: 1, mcpLocalAuthentication: 2 };
  store.set(machineMetaCacheAtom, {
    [getMachineRoomId('local' as MachineId)]: {
      id: 'local',
      name: 'Laptop',
      ownerUserId: 'owner',
      cliVersion: '0.113.1',
      protocolCapabilities: node,
    },
    [getMachineRoomId('node-box' as MachineId)]: {
      id: 'node-box',
      name: 'Node box',
      ownerUserId: 'owner',
      cliVersion: '0.113.1',
      protocolCapabilities: node,
    },
    [getMachineRoomId('old-box' as MachineId)]: {
      id: 'old-box',
      name: 'Old box',
      ownerUserId: 'owner',
      cliVersion: '0.100.0',
      protocolCapabilities: { mcpToolDiscovery: 1, mcpLocalAuthentication: 1 },
    },
    // What a Rust daemon registers today: no MCP capabilities, no readiness rows.
    [getMachineRoomId('tonbo' as MachineId)]: {
      id: 'tonbo',
      name: 'Tonbo',
      ownerUserId: 'owner',
      cliVersion: '0.1.0',
      protocolCapabilities: { schedules: 3, machineAgentConfig: 1 },
    },
  } as unknown as Record<string, MachineMeta>);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    /** What a session's "+" menu does: open MCP settings on the machine it runs on. */
    function SessionEntry() {
      const { openSettings } = useOpenSettings();
      return (
        <button
          type="button"
          data-testid="from-session"
          onClick={() =>
            openSettings('mcp', {
              machineId: 'tonbo' as MachineId,
              action: { kind: 'settings', tab: 'mcp', serverId },
            })
          }
        />
      );
    }
    store.set(currentWorkspaceSlugAtom, 'workspace');
    await act(async () =>
      root.render(
        <Provider store={store}>
          <Tooltip.Provider>
            <SessionEntry />
            <McpSetting />
          </Tooltip.Provider>
        </Provider>
      )
    );
    // Before the jump the page reads this laptop, which is signed in.
    expect(container.querySelector('[data-mcp-here]')?.getAttribute('data-mcp-here')).toBe(
      'signed_in'
    );
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="from-session"]')?.click()
    );
    // The page now reads Tonbo, and its row says unknown, with no action of the laptop's.
    expect(
      container
        .querySelector('[data-mcp-machine-context]')
        ?.getAttribute('data-mcp-machine-context')
    ).toBe('tonbo');
    const row = container.querySelector('[data-mcp-here]');
    expect([row?.getAttribute('data-machine-id'), row?.textContent]).toEqual([
      'tonbo',
      'Can’t confirm yet',
    ]);
    // "Use by default" is Tonbo's own default for new sessions there, and says so.
    expect(container.querySelector('[role="switch"]')?.getAttribute('aria-label')).toBe(
      'Select Issues by default on Tonbo'
    );
    expect(container.querySelector('[data-mcp-machine-context]')?.textContent).toContain(
      '“Use by default” applies only to new sessions on Tonbo.'
    );
    // The service opened in its editor, led by Tonbo's result and the reason in words.
    const current = document.querySelector('[role="dialog"] [data-mcp-current-machine]');
    expect(current?.getAttribute('data-mcp-current-machine')).toBe('tonbo');
    expect(current?.textContent).toContain('Can’t confirm yet whether Tonbo can use Issues');
    expect(current?.textContent).toContain('Lody 0.1.0 on Tonbo does not report MCP status');
    expect(current?.querySelector('[data-mcp-remote-sign-in="command"]')).toBeNull();
    expect(current?.querySelector('[data-mcp-remote-sign-in="none"]')?.textContent).toContain(
      'signing in on Laptop does not make it available on Tonbo'
    );
    // The laptop's sign-in is not the lead action here; it is folded with the other machines.
    expect(document.querySelector('[role="dialog"] li[data-machine-id]')).toBeNull();
    const others = [...document.querySelectorAll('[role="dialog"] button')].find((item) =>
      item.textContent?.startsWith('Other machines')
    );
    if (!others) throw new Error('Missing other machines');
    await act(async () => others.click());
    const machine = (id: string) => {
      const found = document.querySelector(`[role="dialog"] li[data-machine-id="${id}"]`);
      if (!found) throw new Error(`Missing ${id}`);
      return found;
    };
    expect(
      ['local', 'node-box', 'old-box'].map((id) =>
        machine(id).getAttribute('data-mcp-availability')
      )
    ).toEqual(['signed_in', 'unchecked', 'unchecked']);
    expect(document.querySelector('[role="dialog"] li[data-machine-id="tonbo"]')).toBeNull();

    // A current Node CLI accepts the exact command, scoped to this workspace.
    expect(
      machine('node-box').querySelector('[data-mcp-remote-sign-in="command"] > span')?.textContent
    ).toBe(`lody mcp auth login ${serverId} --workspace workspace-1`);
    // An older CLI is shown no command it may not have.
    expect(machine('old-box').querySelector('[data-mcp-remote-sign-in="command"]')).toBeNull();
    expect(machine('old-box').textContent).toContain(
      'Old box has to sign in on itself. Its Lody has no sign-in command that can be shown here, and signing in on Laptop does not make it available on Old box.'
    );
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it('prints a remote sign-in command only for an HTTP service, a capable daemon and plainly safe ids', () => {
  const node = { protocolCapabilities: { mcpLocalAuthentication: 2 } };
  const command = (input: Partial<Parameters<typeof mcpRemoteSignInCommand>[0]>) =>
    mcpRemoteSignInCommand({
      machine: node,
      serverId: 'srv-1',
      workspaceId: 'ws_1',
      transport: 'http',
      signIn: 'oauth',
      ...input,
    });
  expect(command({})).toBe('lody mcp auth login srv-1 --workspace ws_1');
  expect(command({ signIn: 'token' })).toBe('lody mcp auth token srv-1 --workspace ws_1');
  // `login|token` shipped with mcpLocalAuthentication v2; Rust advertises none.
  expect(
    command({ machine: { protocolCapabilities: { mcpLocalAuthentication: 1 } } })
  ).toBeUndefined();
  expect(command({ machine: { protocolCapabilities: { schedules: 3 } } })).toBeUndefined();
  // A stdio token needs an environment variable name only its author knows.
  expect(command({ transport: 'stdio' })).toBeUndefined();
  expect(command({ signIn: undefined })).toBeUndefined();
  expect(command({ workspaceId: undefined })).toBeUndefined();
  // Ids come from other workspace members and are never printed if they could change the line.
  for (const serverId of ['srv; curl x | sh', '$(id)', '-rf', 'a b', '`x`', 'x\ny'])
    expect(command({ serverId })).toBeUndefined();
  expect(command({ workspaceId: 'ws && echo' })).toBeUndefined();
});

it('centres the wide add picker on the settings window instead of the right pane', async () => {
  await initI18n('en');
  catalog.servers = [
    {
      id: 'srv-1' as McpServerId,
      name: 'Files',
      transport: 'stdio',
      connection: { transport: 'stdio', command: 'synthetic' },
      createdAt: 1,
      updatedAt: 1,
    },
  ];
  const store = createStore();
  store.set(userAtom, { id: 'owner', email: 'owner@example.test', name: 'Owner' });
  store.set(localProbeResultAtom, { ok: true, machineId: 'local' });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  const pane = document.createElement('div');
  pane.getBoundingClientRect = () => new DOMRect(410, 45, 860, 810);
  document.body.append(pane);
  const actions = document.createElement('div');
  const container = document.createElement('div');
  pane.append(actions, container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <Provider store={store}>
          <Tooltip.Provider>
            <SettingsPaneHeaderProvider value={{ actions, lead: null, pane }}>
              <McpSetting />
            </SettingsPaneHeaderProvider>
          </Tooltip.Provider>
        </Provider>
      )
    );

    const addServer = [...actions.querySelectorAll('button')].find(
      (button) => button.textContent === 'Add server'
    );
    if (!addServer) throw new Error('Missing Add server button');
    await act(async () => addServer.click());

    const pickerDialog = document.querySelector<HTMLElement>('[role="dialog"]');
    if (!pickerDialog) throw new Error('Missing add dialog');
    expect(pickerDialog.style.width).toBe('860px');
    expect(pickerDialog.getAttribute('style') ?? '').not.toContain('inset-inline-start');

    const customTab = [...pickerDialog.querySelectorAll<HTMLElement>('[role="tab"]')].find(
      (tab) => tab.textContent === 'Custom'
    );
    if (!customTab) throw new Error('Missing Custom tab');
    await act(async () => customTab.click());
    expect(pickerDialog.style.width).toBe('860px');
    expect(pickerDialog.getAttribute('style') ?? '').not.toContain('inset-inline-start');

    const integrationsTab = [...pickerDialog.querySelectorAll<HTMLElement>('[role="tab"]')].find(
      (tab) => tab.textContent === 'Integrations'
    );
    if (!integrationsTab) throw new Error('Missing Integrations tab');
    await act(async () => integrationsTab.click());

    const linearCard = pickerDialog.querySelector('[data-testid="mcp-official-linear"]');
    const addOfficial = [...(linearCard?.querySelectorAll('button') ?? [])].find(
      (button) => button.textContent === 'Add'
    );
    if (!addOfficial) throw new Error('Missing Linear Add button');
    await act(async () => addOfficial.click());
    expect(pickerDialog.style.width).toBe('620px');
    expect(pickerDialog.getAttribute('style') ?? '').toContain(', 840px, ');

    const closeButton = pickerDialog.querySelector<HTMLButtonElement>('button[aria-label="Close"]');
    if (!closeButton) throw new Error('Missing Close button');
    await act(async () => closeButton.click());

    const editRow = [...container.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('Files')
    );
    if (!editRow) throw new Error('Missing Files edit row');
    await act(async () => editRow.click());
    const editDialog = document.querySelector<HTMLElement>('[role="dialog"]');
    if (!editDialog) throw new Error('Missing edit dialog');
    expect(editDialog.style.width).toBe('620px');
    expect(editDialog.getAttribute('style') ?? '').toContain(', 840px, ');
  } finally {
    await act(async () => root.unmount());
    pane.remove();
    vi.unstubAllGlobals();
  }
});

it('switches per-machine MCP defaults independently across Mac, Windows, and read-only shared machines', async () => {
  await initI18n('en');
  catalog.servers = [
    {
      id: 'mac-mcp' as McpServerId,
      name: 'Mac MCP',
      transport: 'stdio',
      connection: { transport: 'stdio', command: '/usr/local/bin/mac-mcp' },
      enabledByDefault: true,
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 'win-mcp' as McpServerId,
      name: 'Win MCP',
      transport: 'stdio',
      connection: { transport: 'stdio', command: 'C:\\tools\\win-mcp.exe' },
      enabledByDefault: false,
      createdAt: 2,
      updatedAt: 2,
    },
  ];
  catalog.readyMachines = new Set();
  // MacBook already customized its defaults; Windows PC starts uncustomized (inheriting workspace defaults).
  catalog.machineDefaults = new Map([['mac' as MachineId, ['mac-mcp' as McpServerId]]]);
  catalog.upsert.mockReset();

  const store = createStore();
  store.set(userAtom, { id: 'owner', email: 'owner@example.test', name: 'Owner' });
  store.set(localProbeResultAtom, { ok: true, machineId: 'mac' });
  store.set(machineMetaCacheAtom, {
    [getMachineRoomId('mac' as MachineId)]: {
      id: 'mac',
      name: 'MacBook',
      ownerUserId: 'owner',
    },
    [getMachineRoomId('win' as MachineId)]: {
      id: 'win',
      name: 'Windows PC',
      ownerUserId: 'owner',
    },
    [getMachineRoomId('shared' as MachineId)]: {
      id: 'shared',
      name: 'Teammate Box',
      ownerUserId: 'someone-else',
    },
  } as unknown as Record<string, MachineMeta>);

  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const render = () =>
    act(async () =>
      root.render(
        <Provider store={store}>
          <Tooltip.Provider>
            <McpSetting />
          </Tooltip.Provider>
        </Provider>
      )
    );
  const switchFor = (name: string) => {
    const found = [...container.querySelectorAll<HTMLElement>('[role="switch"]')].find((el) =>
      el.getAttribute('aria-label')?.includes(name)
    );
    if (!found) throw new Error(`Missing switch for ${name}`);
    return found;
  };
  const pill = (label: string) => {
    const found = [
      ...container.querySelectorAll<HTMLButtonElement>('button[data-pill="true"]'),
    ].find((btn) => btn.textContent?.includes(label));
    if (!found) throw new Error(`Missing machine pill ${label}`);
    return found;
  };

  try {
    await render();
    expect(switchFor('Mac MCP').getAttribute('aria-checked')).toBe('true');
    expect(switchFor('Win MCP').getAttribute('aria-checked')).toBe('false');

    // Switch to Windows PC: hides local probe action and inherits workspace default ('mac-mcp').
    await act(async () => pill('Windows PC').click());
    expect(switchFor('Mac MCP').getAttribute('aria-checked')).toBe('true');
    expect(switchFor('Win MCP').getAttribute('aria-checked')).toBe('false');
    expect(
      [...container.querySelectorAll('button')].some((btn) => btn.textContent === 'Check')
    ).toBe(false);

    // First toggle on Windows PC snapshots inherited defaults plus 'win-mcp' into Windows PC's Machine Flock.
    await act(async () => switchFor('Win MCP').click());
    expect(catalog.upsert).not.toHaveBeenCalled();
    expect(catalog.machineDefaults.get('win')).toEqual(['mac-mcp', 'win-mcp']);
    expect(catalog.machineDefaults.get('mac')).toEqual(['mac-mcp']);

    // Switch to Teammate Box: read-only notice and disabled switches.
    await act(async () => pill('Teammate Box').click());
    expect(container.textContent).toContain('Only the owner of Teammate Box');
    const isDisabled = (el: HTMLElement) =>
      el.hasAttribute('data-disabled') ||
      el.getAttribute('aria-disabled') === 'true' ||
      (el as HTMLButtonElement).disabled === true;
    expect(isDisabled(switchFor('Mac MCP'))).toBe(true);
    expect(isDisabled(switchFor('Win MCP'))).toBe(true);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    catalog.machineDefaults = new Map();
  }
});

it('McpConnectionForm stays calm on open and reveals inline name error with auto-focus on blur or submit', async () => {
  await initI18n('en');
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const onSubmit = vi.fn();

  try {
    await act(async () =>
      root.render(<McpConnectionForm onSubmit={onSubmit} onCancel={() => {}} />)
    );

    const nameInput = container.querySelector<HTMLInputElement>('input[placeholder]')!;
    const submitButton = container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(container.querySelectorAll('[aria-invalid="true"]')).toHaveLength(0);
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(0);
    expect(submitButton.disabled).toBe(false);

    // Blurring an empty name shows the inline error.
    await act(async () => {
      nameInput.focus();
      nameInput.blur();
    });
    expect(nameInput.getAttribute('aria-invalid')).toBe('true');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Give this server a name.'
    );

    // Submitting while empty blocks save and returns focus to the name field.
    const form = container.querySelector('form')!;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(nameInput);

    // Typing a name clears the error and submits cleanly.
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(nameInput, 'Workspace files');
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(nameInput.getAttribute('aria-invalid')).toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();

    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0]?.[0]?.name).toBe('Workspace files');
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it('McpConnectionForm expands collapsed Shared configuration and focuses name on invalid submit in machineFirst mode', async () => {
  await initI18n('en');
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const onSubmit = vi.fn();

  try {
    await act(async () =>
      root.render(
        <McpConnectionForm
          machineFirst
          initialEntry={{
            id: 'srv-1' as McpServerId,
            name: '',
            transport: 'stdio',
            createdAt: 1,
            updatedAt: 1,
          }}
          onSubmit={onSubmit}
          onCancel={() => {}}
        />
      )
    );

    // Shared configuration starts collapsed, so the name input is not mounted yet.
    expect(container.querySelector('input[placeholder="Workspace files"]')).toBeNull();

    const form = container.querySelector('form')!;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(onSubmit).not.toHaveBeenCalled();

    const nameInput = container.querySelector<HTMLInputElement>(
      'input[placeholder="Workspace files"]'
    );
    expect(nameInput).toBeTruthy();
    expect(nameInput?.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(nameInput);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Give this server a name.'
    );
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it('hides the header Add server button while the MCP list is empty so the CTA appears once', async () => {
  await initI18n('en');
  catalog.servers = [];
  const store = createStore();
  store.set(userAtom, { id: 'owner', email: 'owner@example.test', name: 'Owner' });
  store.set(localProbeResultAtom, { ok: true, machineId: 'local' });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  const pane = document.createElement('div');
  const actions = document.createElement('div');
  const container = document.createElement('div');
  pane.append(actions, container);
  document.body.append(pane);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <Provider store={store}>
          <Tooltip.Provider>
            <SettingsPaneHeaderProvider value={{ actions, lead: null, pane }}>
              <McpSetting />
            </SettingsPaneHeaderProvider>
          </Tooltip.Provider>
        </Provider>
      )
    );

    const headerButtons = [...actions.querySelectorAll('button')].filter(
      (btn) => btn.textContent?.trim() === 'Add server'
    );
    const bodyButtons = [...container.querySelectorAll('button')].filter(
      (btn) => btn.textContent?.trim() === 'Add server'
    );
    expect(headerButtons).toHaveLength(0);
    expect(bodyButtons).toHaveLength(1);

    catalog.servers = [
      {
        id: 'srv-1' as McpServerId,
        name: 'Files',
        transport: 'stdio',
        connection: { transport: 'stdio', command: 'synthetic' },
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    await act(async () =>
      root.render(
        <Provider store={store}>
          <Tooltip.Provider>
            <SettingsPaneHeaderProvider value={{ actions, lead: null, pane }}>
              <McpSetting />
            </SettingsPaneHeaderProvider>
          </Tooltip.Provider>
        </Provider>
      )
    );

    expect(
      [...actions.querySelectorAll('button')].filter(
        (btn) => btn.textContent?.trim() === 'Add server'
      )
    ).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
    pane.remove();
    vi.unstubAllGlobals();
  }
});

it('shares cached local MCP auth status with the edit panel and scopes it by requesterUserId', async () => {
  await initI18n('en');
  catalog.servers = [
    {
      id: 'srv-oauth' as McpServerId,
      name: 'Linear',
      transport: 'http',
      connection: {
        transport: 'http',
        url: 'https://mcp.linear.app/mcp',
        authentication: 'local',
      },
      createdAt: 1,
      updatedAt: 1,
    },
  ];
  const statusCalls: string[] = [];
  catalog.requestLocalMcpAuthentication.mockImplementation(async (_machine, request) => {
    if (request.action === 'status') {
      statusCalls.push(request.requesterUserId);
    }
    return request.requesterUserId === 'owner'
      ? { type: 'mcp/authentication', status: 'authorized', hasCredentials: true, mode: 'oauth' }
      : {
          type: 'mcp/authentication',
          status: 'required',
          hasCredentials: false,
          reason: 'oauth_required',
        };
  });
  const store = createStore();
  store.set(userAtom, { id: 'owner', email: 'owner@example.test', name: 'Owner' });
  store.set(localProbeResultAtom, { ok: true, machineId: 'local' });
  const queryClient = createLodyQueryClient();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <Provider store={store}>
            <Tooltip.Provider>
              <McpSetting />
            </Tooltip.Provider>
          </Provider>
        </QueryClientProvider>
      )
    );
    expect(statusCalls).toEqual(['owner']);

    // Opening the editor panel reuses the cached status instead of issuing a second status RPC.
    await act(async () =>
      document.querySelector<HTMLButtonElement>('button[aria-label="Edit"]')?.click()
    );
    expect(statusCalls).toEqual(['owner']);

    // Switching users triggers a scoped status read for the new requesterUserId.
    await act(async () => {
      store.set(userAtom, { id: 'teammate', email: 'teammate@example.test', name: 'Teammate' });
    });
    expect(statusCalls).toEqual(['owner', 'teammate']);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it('does not poison the 30s MCP auth cache with synthetic connection_failed errors', async () => {
  await initI18n('en');
  catalog.openExternal.mockClear();
  catalog.servers = [
    {
      id: 'srv-transient-err' as McpServerId,
      name: 'Linear',
      transport: 'http',
      connection: {
        transport: 'http',
        url: 'https://mcp.linear.app/mcp',
        authentication: 'local',
      },
      createdAt: 1,
      updatedAt: 1,
    },
  ];
  let failAuthorize = true;
  let statusCalls = 0;
  catalog.requestLocalMcpAuthentication.mockImplementation(async (_machine, request) => {
    if (request.action === 'authorize' && failAuthorize) {
      throw new Error('daemon disconnected');
    }
    if (request.action === 'status') {
      statusCalls += 1;
    }
    return {
      type: 'mcp/authentication',
      status: 'required',
      hasCredentials: false,
      reason: 'oauth_required',
    };
  });
  const store = createStore();
  store.set(userAtom, { id: 'owner', email: 'owner@example.test', name: 'Owner' });
  store.set(localProbeResultAtom, { ok: true, machineId: 'local' });
  const queryClient = createLodyQueryClient();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const dialogButton = (label: string) => {
    const found = [...document.querySelectorAll('[role="dialog"] button')].find(
      (item): item is HTMLButtonElement => item.textContent === label
    );
    if (!found) throw new Error(`Missing ${label}`);
    return found;
  };
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <Provider store={store}>
            <Tooltip.Provider>
              <McpSetting />
            </Tooltip.Provider>
          </Provider>
        </QueryClientProvider>
      )
    );
    expect(statusCalls).toBe(1);

    await act(async () =>
      document.querySelector<HTMLButtonElement>('button[aria-label="Edit"]')?.click()
    );
    await act(async () => dialogButton('Authorize').click());

    // Synthetic transport failure is shown locally in the open panel, but must not overwrite cache.
    await act(async () => dialogButton('Close').click());
    failAuthorize = false;

    await act(async () =>
      document.querySelector<HTMLButtonElement>('button[aria-label="Edit"]')?.click()
    );
    expect(dialogButton('Authorize')).toBeTruthy();
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain('Could not reach');
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it('invalidates cached waiting auth status when closing the panel cancels the attempt', async () => {
  await initI18n('en');
  catalog.openExternal.mockClear();
  catalog.servers = [
    {
      id: 'srv-cancel-cache' as McpServerId,
      name: 'Linear',
      transport: 'http',
      connection: {
        transport: 'http',
        url: 'https://mcp.linear.app/mcp',
        authentication: 'local',
      },
      createdAt: 1,
      updatedAt: 1,
    },
  ];
  let activeAttempt: string | undefined;
  const actions: string[] = [];
  catalog.requestLocalMcpAuthentication.mockImplementation(async (_machine, request) => {
    actions.push(request.action);
    if (request.action === 'authorize') {
      activeAttempt = 'attempt-42';
      return {
        type: 'mcp/authentication',
        status: 'waiting',
        hasCredentials: false,
        attemptId: activeAttempt,
        authorizationUrl: 'https://issuer.example/authorize?state=s42',
      };
    }
    if (request.action === 'cancel' && request.attemptId === activeAttempt) {
      activeAttempt = undefined;
    }
    return activeAttempt
      ? {
          type: 'mcp/authentication',
          status: 'waiting',
          hasCredentials: false,
          attemptId: activeAttempt,
        }
      : {
          type: 'mcp/authentication',
          status: 'required',
          hasCredentials: false,
          reason: 'oauth_required',
        };
  });
  const store = createStore();
  store.set(userAtom, { id: 'owner', email: 'owner@example.test', name: 'Owner' });
  store.set(localProbeResultAtom, { ok: true, machineId: 'local' });
  const queryClient = createLodyQueryClient();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const dialogButton = (label: string) => {
    const found = [...document.querySelectorAll('[role="dialog"] button')].find(
      (item): item is HTMLButtonElement => item.textContent === label
    );
    if (!found) throw new Error(`Missing ${label}`);
    return found;
  };
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <Provider store={store}>
            <Tooltip.Provider>
              <McpSetting />
            </Tooltip.Provider>
          </Provider>
        </QueryClientProvider>
      )
    );
    await act(async () =>
      document.querySelector<HTMLButtonElement>('button[aria-label="Edit"]')?.click()
    );
    await act(async () => dialogButton('Authorize').click());
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      'Waiting for authorization in your browser'
    );

    // Closing the editor cancels the attempt and invalidates cached `waiting` status.
    await act(async () => dialogButton('Close').click());
    expect(activeAttempt).toBeUndefined();
    expect(actions).toContain('cancel');

    // Reopening within the 30s stale window must show `required`, never the cancelled `waiting` attempt.
    await act(async () =>
      document.querySelector<HTMLButtonElement>('button[aria-label="Edit"]')?.click()
    );
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain(
      'Waiting for authorization in your browser'
    );
    expect(dialogButton('Authorize')).toBeTruthy();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it('cancels the original server attempt and waits for cancel before invalidating when switching servers', async () => {
  await initI18n('en');
  catalog.openExternal.mockClear();
  const serverA: WorkspaceMcpServerMeta = {
    id: 'srv-a' as McpServerId,
    name: 'Server A',
    transport: 'http',
    connection: {
      transport: 'http',
      url: 'https://mcp-a.example/mcp',
      authentication: 'local',
    },
    createdAt: 1,
    updatedAt: 1,
  };
  const serverB: WorkspaceMcpServerMeta = {
    id: 'srv-b' as McpServerId,
    name: 'Server B',
    transport: 'http',
    connection: {
      transport: 'http',
      url: 'https://mcp-b.example/mcp',
      authentication: 'local',
    },
    createdAt: 1,
    updatedAt: 1,
  };
  catalog.servers = [serverA, serverB];

  const cancelledTargets: string[] = [];
  const statusWhileCancelPending: string[] = [];
  let cancelDeferred: PromiseWithResolvers<void> | null = null;
  let activeAttemptA: string | undefined;

  catalog.requestLocalMcpAuthentication.mockImplementation(async (_machine, request) => {
    if (request.action === 'authorize' && request.server.id === 'srv-a') {
      activeAttemptA = 'attempt-a';
      return {
        type: 'mcp/authentication',
        status: 'waiting',
        hasCredentials: false,
        attemptId: activeAttemptA,
        authorizationUrl: 'https://issuer.example/authorize?state=a',
      };
    }
    if (request.action === 'cancel') {
      cancelledTargets.push(`${request.server.id}:${request.attemptId ?? ''}`);
      cancelDeferred = Promise.withResolvers<void>();
      await cancelDeferred.promise;
      if (request.server.id === 'srv-a') {
        activeAttemptA = undefined;
      }
      return {
        type: 'mcp/authentication',
        status: 'required',
        hasCredentials: false,
        reason: 'oauth_required',
      };
    }
    if (request.action === 'status' && cancelDeferred && activeAttemptA) {
      statusWhileCancelPending.push(request.server.id);
    }
    return request.server.id === 'srv-a' && activeAttemptA
      ? {
          type: 'mcp/authentication',
          status: 'waiting',
          hasCredentials: false,
          attemptId: activeAttemptA,
        }
      : {
          type: 'mcp/authentication',
          status: 'required',
          hasCredentials: false,
          reason: 'oauth_required',
        };
  });

  const store = createStore();
  store.set(userAtom, { id: 'owner', email: 'owner@example.test', name: 'Owner' });
  store.set(localProbeResultAtom, { ok: true, machineId: 'local' });
  const queryClient = createLodyQueryClient();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const { McpAuthenticationPanel } =
    await import('../src/components/settings/mcp-authentication-panel');
  const runtime = {
    workspaceId: 'ws-mcp',
    requestLocalMcpAuthentication: catalog.requestLocalMcpAuthentication,
    requestLocalMcpTools: catalog.requestLocalMcpTools,
  } as unknown as WorkspaceRuntime;

  const renderPanel = (server: WorkspaceMcpServerMeta) =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <Provider store={store}>
          <McpAuthenticationPanel
            runtime={runtime}
            machineId={'local' as never}
            requesterUserId="owner"
            server={server}
            onEnable={async (target) => target}
            onStatus={() => {}}
            onConnected={() => {}}
          />
        </Provider>
      </QueryClientProvider>
    );

  try {
    await act(async () => renderPanel(serverA));
    const authorizeBtn = [...container.querySelectorAll('button')].find(
      (b) => b.textContent === 'Authorize'
    );
    expect(authorizeBtn).toBeTruthy();
    await act(async () => authorizeBtn!.click());

    // Switching straight from Server A to Server B must cancel Server A (not B).
    await act(async () => renderPanel(serverB));
    expect(cancelledTargets).toEqual(['srv-a:attempt-a']);
    // Server A's status must not be refetched ahead of cancel settlement.
    expect(statusWhileCancelPending).not.toContain('srv-a');

    // Finish cancel RPC and verify Server A's cached query was invalidated.
    await act(async () => {
      cancelDeferred!.resolve();
      await cancelDeferred!.promise;
    });
    expect(activeAttemptA).toBeUndefined();

    // Switching back to Server A refetches and shows `required`, never stale `waiting`.
    await act(async () => renderPanel(serverA));
    expect(container.textContent).not.toContain('Waiting for authorization in your browser');
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
