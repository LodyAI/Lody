// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { it, expect, vi } from 'vitest';
const mockedVisibleMachines = vi.hoisted(() => ({
  machines: new Map<string, unknown>(),
  accessByMachineId: new Map<string, unknown>(),
}));
vi.mock('../src/hooks/use-visible-machine-metas', () => ({
  useVisibleMachineMetas: () => ({
    machines: mockedVisibleMachines.machines,
    accessByMachineId: mockedVisibleMachines.accessByMachineId,
    isLoading: false,
  }),
}));
import {
  createTranscriptSurfaces,
  TranscriptMarkdown,
  TranscriptTool,
} from '../src/plugins/transcript-surfaces';
import { surfaceSourceKey } from '../src/plugins/identity';
import '../src/plugins/settings-fields';
it('keeps the selected block and its local input alive through 20 transcript deltas and fence closure', () => {
  const scope = new AbortController();
  const container = document.createElement('div');
  const root = createRoot(container);
  const session = { workspaceId: 'w', machineId: 'm', sessionId: 's' };
  const { messages } = createTranscriptSurfaces(
    { workspaceId: 'w', dev: { machineId: 'm' }, pluginId: 'reports', digest: 'v1' } as Parameters<
      typeof createTranscriptSurfaces
    >[0],
    scope.signal,
    { useLody: () => ({ drafts: {} }) } as Parameters<typeof createTranscriptSurfaces>[2]
  );
  messages.renderBlock({
    id: 'report',
    languages: ['report'],
    Component: ({ blockId, streaming, code }) => {
      const [expanded, set] = useState(false);
      return (
        <button data-report="" onClick={() => set(true)}>
          {[blockId, streaming, expanded, code.trim()].join('|')}
        </button>
      );
    },
  });
  const draw = (i: number, closed = false) =>
    act(() =>
      root.render(
        <TranscriptMarkdown
          target={{ session: session as never }}
          turnId="turn"
          ordinal={() => 2}
          streaming={!closed}
          text={
            '~~~unsupported\nignored\n~~~\n```report\n' + 'x'.repeat(i) + (closed ? '\n```' : '')
          }
          render={(s) => s}
        />
      )
    );
  try {
    draw(0);
    const button = container.querySelector<HTMLButtonElement>('[data-report]')!;
    act(() => button.click());
    for (let i = 1; i <= 20; i++) {
      draw(i);
      expect(button.textContent).toBe(`turn:block:3|true|true|${'x'.repeat(i)}`);
    }
    draw(20, true);
    expect(container.querySelector('[data-report]')).toBe(button);
    expect(button.textContent).toContain('|false|true|');
    act(() => container.querySelector('button')!.click());
    expect(container.querySelector('pre')?.textContent).toBe(
      '```report\n' + 'x'.repeat(20) + '\n```'
    );
  } finally {
    act(() => root.unmount());
    scope.abort();
  }
});
it('restores the native tool row when a winning matcher crashes and reveals the next renderer after disposal', () => {
  const rootNode = document.createElement('div'),
    root = createRoot(rootNode),
    high = new AbortController(),
    low = new AbortController();
  const session = {
    workspaceId: 'w',
    machineId: 'm',
    sessionId: 's',
  } as import('@lody/plugin-sdk').SessionRef;
  const call = {
    toolName: 'shell',
    toolCallId: '1',
    acpKind: 'execute',
    command: 'node --test',
    status: 'completed',
    title: 'test',
    locations: [],
  } as const;
  const register = (id: string, scope: AbortController) =>
    createTranscriptSurfaces(
      { workspaceId: 'w', dev: { machineId: 'm' }, pluginId: id, digest: 'v1' } as Parameters<
        typeof createTranscriptSurfaces
      >[0],
      scope.signal,
      { useLody: () => ({ drafts: {} }) } as Parameters<typeof createTranscriptSurfaces>[2]
    ).tools;
  register('tests', low).matchRender({
    id: 'shell',
    match: { acpKinds: ['execute'], commandPattern: '(vitest|node --test)' },
    Component: () => <span>Test summary</span>,
  });
  register('broken', high).matchRender({
    id: 'shell',
    priority: 1,
    match: { toolNames: ['shell'] },
    Component: () => {
      throw Error('synthetic renderer failure');
    },
  });
  try {
    act(() =>
      root.render(
        <TranscriptTool target={{ session }} call={call} raw={<pre>native details</pre>} />
      )
    );
    expect(rootNode.querySelector('pre')?.textContent).toBe('native details');
    act(() => high.abort());
    expect(rootNode.textContent).toContain('Test summary');
    act(() => rootNode.querySelector('button')!.click());
    expect(rootNode.querySelector('pre')?.textContent).toBe('native details');
  } finally {
    act(() => root.unmount());
    low.abort();
    high.abort();
  }
});

it('keeps raw identity isolated, secrets absent and selection stable across unrelated updates', async () => {
  const { snapshotBindings } = await import('../src/plugins/raw-snapshots');
  const scope = new AbortController();
  let update = () => {},
    reads = 0;
  const raw = {
    createdByPluginId: 'owner',
    businessKey: 'job',
    title: 'a',
    nested: {
      authorization: 'private',
      client_secret: 'private',
      businessKey: 'fake',
      createdByPluginId: 'foreign',
    },
  };
  const source = {
    identity: () => [raw],
    async open(_target: unknown, notify: () => void) {
      update = notify;
      return {
        identity: [raw],
        read() {
          reads++;
          return raw;
        },
      };
    },
  };
  const bindings = snapshotBindings(
    'w',
    'foreign',
    scope.signal,
    () => source,
    () => () => {}
  );
  const target = {
    kind: 'session-meta',
    session: { workspaceId: 'w', machineId: 'm', sessionId: 's' },
  } as import('@lody/plugin-sdk').UnstableSnapshotTarget;
  expect(reads).toBe(0);
  const snap = await bindings.unstable.readSnapshot(target);
  expect(snap.doc).not.toHaveProperty('businessKey');
  expect(snap.doc.nested).toBeUndefined();
  expect(Object.isFrozen(snap.doc)).toBe(true);
  raw.title = 'b';
  expect(snap.doc.title).toBe('a');
  const el = document.createElement('div'),
    root = createRoot(el);
  let renders = 0;
  function Consumer() {
    const q = bindings.useUnstableLodySnapshot(target, (s) => s.doc.title);
    renders++;
    return <>{q.status === 'ready' ? String(q.data) : q.status}</>;
  }
  await act(async () => root.render(<Consumer />));
  expect(el.textContent).toBe('b');
  const previous = renders;
  await act(async () => {
    raw.nested.authorization = 'rotated';
    update();
  });
  expect(renders).toBe(previous);
  await act(async () => {
    raw.title = 'c';
    update();
  });
  expect(el.textContent).toBe('c');
  act(() => root.unmount());
  const count = reads;
  update();
  expect(reads).toBe(count);
  scope.abort();
  await expect(bindings.unstable.readSnapshot(target)).rejects.toThrow();
});

it('rejects over-budget UTF-8 projections and leaves unexpected future host fields invisible', async () => {
  const { snapshotDocument } = await import('../src/plugins/raw-snapshots');
  const source = { title: 'ok', unknownGrantEnvelope: 'not plugin data' };
  expect(snapshotDocument(source, [], 'example', '1', 'session-meta').doc).toEqual({ title: 'ok' });
  expect(() =>
    snapshotDocument({ ...source, title: '界'.repeat(175000) }, [], 'example', '1', 'session-meta')
  ).toThrow('byte limit');
  expect(() =>
    snapshotDocument({ sessions: { a: source } }, [], 'example', '1', 'workspace-state')
  ).toThrow();
});
it('unmounts routed content when its installation retires', async () => {
  const { scopedSlots, RoutedSurface } = await import('../src/plugins/shell-surfaces');
  const el = document.createElement('div');
  const root = createRoot(el);
  const scope = new AbortController();
  scopedSlots(
    'workspace',
    'source',
    {} as never,
    scope.signal,
    undefined,
    undefined,
    'example'
  )('screen', 'report', () => <article>Report</article>);
  try {
    await act(async () =>
      root.render(
        <RoutedSurface
          workspaceId="workspace"
          pluginId="example"
          kind="screen"
          id="report"
          params={{}}
        />
      )
    );
    expect(el.textContent).toBe('Report');
    await act(async () => scope.abort());
    expect(el.textContent).toBe('');
  } finally {
    await act(async () => root.unmount());
  }
});
it('keeps the remote Keychain editor outside plugin event ancestry and returns only configured state', async () => {
  const { settingsFields, PluginSecretEditorProvider } =
    await import('../src/plugins/settings-fields');
  const signal = new AbortController();
  const entry = {
    workspaceId: 'ws',
    dev: { manifest: { config: { token: { type: 'secret', label: 'Token' } } } },
  };
  const writes: unknown[] = [];
  const observed: unknown[] = [];
  const { PluginSecretField } = settingsFields(
    entry as never,
    signal.signal,
    (id) =>
      ({
        ...entry,
        setSecret: async (key: string, value: string) => {
          writes.push({ id, key, value });
        },
      }) as never
  );
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <PluginSecretEditorProvider>
          <div
            onInputCapture={() => observed.push('input')}
            onSubmitCapture={() => observed.push('submit')}
          >
            <PluginSecretField
              fieldKey="token"
              target={{ workspaceId: 'ws', machineId: 'remote' } as never}
              onSaved={(state) => observed.push(state)}
            />
          </div>
        </PluginSecretEditorProvider>
      )
    );
    await act(async () => container.querySelector('button')!.click());
    const input = document.querySelector<HTMLInputElement>('input[type=password]')!;
    input.value = 'synthetic';
    await act(async () => {
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(writes).toEqual([{ id: 'remote', key: 'token', value: 'synthetic' }]);
    expect(observed).toEqual([{ configured: true }]);
    expect(document.querySelector('input[type=password]')).toBeNull();
  } finally {
    signal.abort();
    await act(async () => root.unmount());
    container.remove();
  }
});

it('saves only the declared settings a reader changed, in the type the manifest declares', async () => {
  const { settingsFields } = await import('../src/plugins/settings-fields');
  const signal = new AbortController();
  const writes: unknown[] = [];
  const entry = {
    workspaceId: 'ws',
    pluginId: 'example',
    dev: {
      manifest: {
        config: {
          label: { type: 'string', label: 'Label', scope: 'machine' },
          retries: { type: 'number', label: 'Retries', scope: 'machine' },
        },
      },
    },
  };
  const machine = {
    ...entry,
    control: async (action: string, changes: unknown) => {
      writes.push({ action, changes });
    },
  };
  const { PluginConfigForm } = settingsFields(
    entry as never,
    signal.signal,
    () => machine as never
  );
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <PluginConfigForm
          scope="machine"
          target={{ workspaceId: 'ws', machineId: 'remote' } as never}
        />
      )
    );
    const save = container.querySelector<HTMLButtonElement>('button[type=submit]')!;
    // A form nobody has edited has nothing to write.
    expect(save.disabled).toBe(true);

    // Each field is named by its row's label, never by a second copy of the text.
    const label = container.querySelector<HTMLInputElement>(
      'input[aria-labelledby="plugin-config-example-label"]'
    )!;
    expect(label).not.toBeNull();
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setValue.call(label, 'synthetic');
      label.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(save.disabled).toBe(false);

    await act(async () => {
      label.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(writes).toEqual([{ action: 'configure', changes: { label: 'synthetic' } }]);
  } finally {
    signal.abort();
    await act(async () => root.unmount());
    container.remove();
  }
});

it('renders inline unavailable state instead of crashing when switching PluginConfigForm to offline or missing machines', async () => {
  const { settingsFields } = await import('../src/plugins/settings-fields');
  const signal = new AbortController();
  const entry = {
    workspaceId: 'ws',
    pluginId: 'instabox',
    dev: {
      manifest: {
        config: {
          apiKey: { type: 'secret', label: 'API key' },
          templateId: { type: 'string', label: 'Template', scope: 'machine', default: 'default' },
        },
      },
    },
  };
  const onlineMachine = {
    ...entry,
    inspection: { preferences: { templateId: 'agent-browser' }, configured: ['apiKey'] },
    setSecret: async () => {},
    control: async () => {},
  };
  const { PluginConfigForm } = settingsFields(entry as never, signal.signal, (id) => {
    if (id === 'online') return onlineMachine as never;
    if (id === 'offline')
      throw Object.assign(Error('Machine offline'), { code: 'machine_offline' });
    throw Object.assign(Error('Extension unavailable on machine'), { code: 'not_found' });
  });
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <PluginConfigForm
          scope="machine"
          target={{ workspaceId: 'ws', machineId: 'online' } as never}
        />
      )
    );
    const input = container.querySelector<HTMLInputElement>(
      'input[aria-labelledby="plugin-config-instabox-templateId"]'
    )!;
    expect(input.value).toBe('agent-browser');

    await act(async () =>
      root.render(
        <PluginConfigForm
          scope="machine"
          target={{ workspaceId: 'ws', machineId: 'offline' } as never}
        />
      )
    );
    expect(container.textContent).toContain('offline');
    expect(container.querySelector('input')).toBeNull();

    await act(async () =>
      root.render(
        <PluginConfigForm
          scope="machine"
          target={{ workspaceId: 'ws', machineId: 'missing' } as never}
        />
      )
    );
    expect(container.textContent).toContain('not available');

    // Switching back to the online machine restores the form without needing remount.
    await act(async () =>
      root.render(
        <PluginConfigForm
          scope="machine"
          target={{ workspaceId: 'ws', machineId: 'online' } as never}
        />
      )
    );
    expect(
      container.querySelector<HTMLInputElement>(
        'input[aria-labelledby="plugin-config-instabox-templateId"]'
      )?.value
    ).toBe('agent-browser');
  } finally {
    signal.abort();
    await act(async () => root.unmount());
    container.remove();
  }
});

it('shows a visible error fallback instead of going blank when a settings page throws during render', async () => {
  const { scopedSlots, PluginInstallationSettings } = await import('../src/plugins/shell-surfaces');
  const scope = new AbortController();
  const source = surfaceSourceKey({ pluginId: 'broken', sourceKey: 'workspace', digest: 'v1' });
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  scopedSlots(
    'ws',
    source,
    {} as never,
    scope.signal,
    'workspace',
    undefined,
    'broken',
    '1.0'
  )(
    'workspaceSettings',
    'broken-page',
    () => {
      throw new Error('boom');
    },
    'Broken settings'
  );
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <PluginInstallationSettings
          entry={
            {
              sourceKey: 'workspace',
              dev: { machineId: 'workspace', manifest: { version: '1.0' } },
              workspaceId: 'ws',
              pluginId: 'broken',
              digest: 'v1',
            } as never
          }
        />
      )
    );
    expect(container.textContent).toContain('Broken settings');
    expect(container.textContent).toContain('failed to render');
  } finally {
    consoleError.mockRestore();
    scope.abort();
    await act(async () => root.unmount());
    container.remove();
  }
});

it('keeps the InstaBox settings page usable when switching to an offline, disabled, or unconfigured machine', async () => {
  const { WorkspaceClientPlugins } = await import('../src/plugins/client-host-provider');
  const { builtinClientCatalog, setBuiltinClientPluginEnabled } =
    await import('../src/plugins/builtins/catalog');
  const { createWorkspacePluginRegistry } =
    await import('../src/plugins/workspace-plugin-registry');
  const { WorkspacePluginReads } = await import('../src/plugins/workspace-client');
  const { PluginInstallationSettings } = await import('../src/plugins/shell-surfaces');
  const { createTestI18n, withTestI18n } = await import('./test-i18n');

  const workspace = 'ws-instabox-switch-test';
  setBuiltinClientPluginEnabled(workspace, 'instabox', true);
  const owner = new WorkspaceClientPlugins(workspace, 'instabox-switch');
  const reads = new WorkspacePluginReads(workspace);
  const i18n = createTestI18n();
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
    .IS_REACT_ACT_ENVIRONMENT;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const openSelectAndChoose = async (labelPart: string) => {
    const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Machine"]')!;
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger.click();
    });
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) =>
      el.textContent?.includes(labelPart)
    );
    expect(option, `option containing ${labelPart}`).toBeDefined();
    await act(async () => {
      option!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
      option!.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, button: 0 }));
      option!.click();
    });
  };
  try {
    const builtins = builtinClientCatalog(workspace, 'm-online', (entry) =>
      createWorkspacePluginRegistry(entry, reads, owner)
    );
    const instaboxManifest = builtins.find((item) => item.pluginId === 'instabox')!.dev.manifest;
    const onlineMachineHalf = {
      workspaceId: workspace,
      sourceKey: 'machine:m-online' as const,
      machineId: 'm-online',
      pluginId: 'instabox',
      digest: '',
      enabled: true,
      inspection: { preferences: { templateId: 'agent-browser' }, configured: ['apiKey'] },
      setSecret: async () => {},
      control: async () => {},
      machinePort: {
        call: async (_method: string, descriptorId: string) =>
          descriptorId === 'instabox.templates'
            ? { templates: [] }
            : { configured: true, sandbox: null },
      },
      dev: {
        workspaceId: workspace,
        machineId: 'm-online',
        owner: true,
        manifest: instaboxManifest,
      },
      registry: () => ({}) as never,
    };
    const disabledMachineHalf = {
      ...onlineMachineHalf,
      sourceKey: 'machine:m-disabled' as const,
      machineId: 'm-disabled',
      enabled: false,
      inspection: { preferences: { templateId: 'custom-tpl' }, configured: [] },
      dev: {
        ...onlineMachineHalf.dev,
        machineId: 'm-disabled',
      },
    };
    owner.setOnlineMachines(['m-online', 'm-disabled', 'm-no-ext', 'm-remote-local-only']);
    owner.setLocalOnlyMachines(['m-remote-local-only']);
    await owner.update([...builtins, onlineMachineHalf as never, disabledMachineHalf as never]);
    reads.publish({
      machines: [
        {
          machine: { workspaceId: workspace, machineId: 'm-online' } as never,
          name: 'DESKTOP-ONLINE',
          presence: 'online',
          agentConfigs: [],
        },
        {
          machine: { workspaceId: workspace, machineId: 'm-disabled' } as never,
          name: 'ONLINE-DISABLED',
          presence: 'online',
          agentConfigs: [],
        },
        {
          machine: { workspaceId: workspace, machineId: 'm-no-ext' } as never,
          name: 'ONLINE-NO-EXT',
          presence: 'online',
          agentConfigs: [],
        },
        {
          machine: { workspaceId: workspace, machineId: 'm-remote-local-only' } as never,
          name: 'ONLINE-REMOTE',
          presence: 'online',
          agentConfigs: [],
        },
        {
          machine: { workspaceId: workspace, machineId: 'm-offline' } as never,
          name: 'MY-MAC',
          presence: 'offline',
          agentConfigs: [],
        },
      ],
      plugins: [
        {
          pluginId: 'instabox',
          title: 'InstaBox sandboxes',
          version: '0.1.0',
          enabled: true,
          state: 'running',
          clientDigest: '',
          machine: { workspaceId: workspace, machineId: 'm-online' } as never,
        },
        {
          pluginId: 'instabox',
          title: 'InstaBox sandboxes',
          version: '0.1.0',
          enabled: false,
          state: 'disabled',
          clientDigest: '',
          machine: { workspaceId: workspace, machineId: 'm-disabled' } as never,
        },
      ],
    });

    const entry = owner
      .installations()
      .find((item) => item.pluginId === 'instabox' && item.sourceKey === 'workspace')!;
    await act(async () =>
      root.render(withTestI18n(<PluginInstallationSettings entry={entry} />, i18n))
    );
    expect(container.textContent).toContain('DESKTOP-ONLINE');
    const advancedToggle = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.includes('Advanced options')
    )!;
    expect(advancedToggle).toBeDefined();
    await act(async () => {
      advancedToggle.click();
    });
    expect(
      container.querySelector<HTMLInputElement>(
        'input[aria-labelledby="plugin-config-instabox-templateId"]'
      )?.value
    ).toBe('agent-browser');

    // Switch to the offline machine: selector stays mounted and an offline warning renders.
    await openSelectAndChoose('MY-MAC (offline)');
    expect(container.querySelector('button[aria-label="Machine"]')).not.toBeNull();
    expect(container.textContent).toContain('MY-MAC is offline');

    // Switch to the online machine where instabox is installed but disabled: config form
    // still renders with that machine's stored value and explains how to enable sandboxes.
    await openSelectAndChoose('ONLINE-DISABLED');
    expect(container.querySelector('button[aria-label="Machine"]')).not.toBeNull();
    expect(
      container.querySelector<HTMLInputElement>(
        'input[aria-labelledby="plugin-config-instabox-templateId"]'
      )?.value
    ).toBe('custom-tpl');
    expect(container.textContent).toContain('Enable InstaBox sandboxes on ONLINE-DISABLED');

    // Switch to the online machine that does not have instabox installed: still no crash.
    await openSelectAndChoose('ONLINE-NO-EXT');
    expect(container.querySelector('button[aria-label="Machine"]')).not.toBeNull();
    expect(container.textContent).toContain('not available on the selected machine');

    // Switch to a remote machine in a non-E2EE workspace: tells the user to configure locally.
    await openSelectAndChoose('ONLINE-REMOTE');
    expect(container.querySelector('button[aria-label="Machine"]')).not.toBeNull();
    expect(container.textContent).toContain(
      'Configure this extension directly on the selected machine.'
    );
  } finally {
    await act(async () => root.unmount());
    container.remove();
    await owner.close();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
  }
});

it('deduplicates InstaBox templates and adopts m_ sandbox ids with immediate status update', async () => {
  const { WorkspaceClientPlugins } = await import('../src/plugins/client-host-provider');
  const { builtinClientCatalog, setBuiltinClientPluginEnabled } =
    await import('../src/plugins/builtins/catalog');
  const { createWorkspacePluginRegistry } =
    await import('../src/plugins/workspace-plugin-registry');
  const { WorkspacePluginReads } = await import('../src/plugins/workspace-client');
  const { PluginInstallationSettings } = await import('../src/plugins/shell-surfaces');
  const { createTestI18n, withTestI18n } = await import('./test-i18n');

  const workspace = 'ws-instabox-ui-test';
  setBuiltinClientPluginEnabled(workspace, 'instabox', true);
  const owner = new WorkspaceClientPlugins(workspace, 'instabox-ui');
  const reads = new WorkspacePluginReads(workspace);
  const i18n = createTestI18n();
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
    .IS_REACT_ACT_ENVIRONMENT;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const adoptInputs: unknown[] = [];
  let adopted: { sandboxId: string; name: string; state: 'running' } | null = null;
  try {
    const builtins = builtinClientCatalog(workspace, 'm-online', (entry) =>
      createWorkspacePluginRegistry(entry, reads, owner)
    );
    const instaboxManifest = builtins.find((item) => item.pluginId === 'instabox')!.dev.manifest;
    const onlineMachineHalf = {
      workspaceId: workspace,
      sourceKey: 'machine:m-online' as const,
      machineId: 'm-online',
      pluginId: 'instabox',
      digest: '',
      enabled: true,
      inspection: { preferences: { templateId: 'agent-browser' }, configured: ['apiKey'] },
      setSecret: async () => {},
      control: async () => {},
      machinePort: {
        call: async (_method: string, descriptorId: string, _target: unknown, input: unknown) => {
          if (descriptorId === 'templates') {
            return {
              configured: true,
              configuredTemplateId: 'agent-browser',
              templates: [
                { id: 'agent-browser', creatable: false },
                { id: 'agent-browser', creatable: true, default: true },
                { id: 'agent-browser', creatable: true },
                { id: 'android', creatable: false },
                { id: 'android', creatable: true },
              ],
            };
          }
          if (descriptorId === 'adopt') {
            adoptInputs.push(input);
            adopted = {
              sandboxId: 'm_0123456789abcdefghjkmnpqrs',
              name: 'lody-ddd034',
              state: 'running',
            };
            return { configured: true, sandbox: adopted };
          }
          return { configured: true, sandbox: adopted };
        },
      },
      dev: {
        workspaceId: workspace,
        machineId: 'm-online',
        owner: true,
        manifest: instaboxManifest,
      },
      registry: () => ({}) as never,
    };
    owner.setOnlineMachines(['m-online']);
    await owner.update([...builtins, onlineMachineHalf as never]);
    reads.publish({
      machines: [
        {
          machine: { workspaceId: workspace, machineId: 'm-online' } as never,
          name: 'DESKTOP-ONLINE',
          presence: 'online',
          agentConfigs: [],
        },
      ],
      plugins: [
        {
          pluginId: 'instabox',
          title: 'InstaBox sandboxes',
          version: '0.1.1',
          enabled: true,
          state: 'running',
          clientDigest: '',
          machine: { workspaceId: workspace, machineId: 'm-online' } as never,
        },
      ],
    });

    const entry = owner
      .installations()
      .find((item) => item.pluginId === 'instabox' && item.sourceKey === 'workspace')!;
    await act(async () =>
      root.render(withTestI18n(<PluginInstallationSettings entry={entry} />, i18n))
    );

    const templateTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Template"]'
    )!;
    expect(templateTrigger).not.toBeNull();
    await act(async () => {
      templateTrigger.click();
    });
    const optionTexts = [...document.querySelectorAll<HTMLElement>('[role="option"]')].map((el) =>
      el.textContent?.trim()
    );
    expect(optionTexts).toEqual(['agent-browser', 'android']);
    await act(async () => {
      templateTrigger.click();
    });

    const adoptInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="sandbox id or name"]'
    )!;
    expect(adoptInput).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(adoptInput, 'm_0123456789abcdefghjkmnpqrs');
      adoptInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const confirmButton = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.trim() === 'Attach'
    )!;
    expect(confirmButton).toBeDefined();
    await act(async () => {
      confirmButton.click();
    });
    expect(adoptInputs).toEqual([{ sandboxId: 'm_0123456789abcdefghjkmnpqrs' }]);
    expect(container.textContent).toContain('lody-ddd034');
    expect(container.textContent).toContain('Running');

    // Open the record menu and click Delete: opens a confirmation AlertDialog.
    const menuTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="lody-ddd034"]'
    )!;
    expect(menuTrigger).not.toBeNull();
    await act(async () => {
      menuTrigger.click();
    });
    const deleteItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (el) => el.textContent?.trim() === 'Delete'
    )!;
    expect(deleteItem).toBeDefined();
    await act(async () => {
      deleteItem.click();
    });
    expect(document.body.textContent).toContain('Delete sandbox lody-ddd034?');
  } finally {
    await act(async () => root.unmount());
    container.remove();
    await owner.close();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
  }
});

it('wakes an InstaBox sandbox after idle auto-suspend when its Lody machine is offline', async () => {
  const { WorkspaceClientPlugins } = await import('../src/plugins/client-host-provider');
  const { builtinClientCatalog, setBuiltinClientPluginEnabled } =
    await import('../src/plugins/builtins/catalog');
  const { createWorkspacePluginRegistry } =
    await import('../src/plugins/workspace-plugin-registry');
  const { WorkspacePluginReads } = await import('../src/plugins/workspace-client');
  const { PluginSidebar } = await import('../src/plugins/shell-surfaces');
  const { messageSubmitted } = await import('../src/plugins/session-events');
  const { createTestI18n, withTestI18n } = await import('./test-i18n');

  const workspace = 'ws-instabox-wake-test';
  setBuiltinClientPluginEnabled(workspace, 'instabox', true);
  const owner = new WorkspaceClientPlugins(workspace, 'instabox-wake');
  const reads = new WorkspacePluginReads(workspace);
  const i18n = createTestI18n();
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
    .IS_REACT_ACT_ENVIRONMENT;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  let wakeCalls = 0;
  try {
    const builtins = builtinClientCatalog(workspace, 'm-host', (entry) =>
      createWorkspacePluginRegistry(entry, reads, owner)
    );
    const instaboxManifest = builtins.find((item) => item.pluginId === 'instabox')!.dev.manifest;
    const hostMachineHalf = {
      workspaceId: workspace,
      sourceKey: 'machine:m-host' as const,
      machineId: 'm-host',
      pluginId: 'instabox',
      digest: '',
      enabled: true,
      inspection: { preferences: {}, configured: ['apiKey'] },
      setSecret: async () => {},
      control: async () => {},
      machinePort: {
        call: async (_method: string, descriptorId: string) => {
          if (descriptorId === 'ensureAwake') {
            wakeCalls += 1;
            return {
              sandbox: { sandboxId: 'm_sbx', name: 'lody-wake01', state: 'running', ready: true },
              daemonRestarted: false,
            };
          }
          // Simulates stale cached status still saying `running` after server-side idle suspend.
          return {
            configured: true,
            sandbox: { sandboxId: 'm_sbx', name: 'lody-wake01', state: 'running', ready: true },
          };
        },
      },
      dev: {
        workspaceId: workspace,
        machineId: 'm-host',
        owner: true,
        manifest: instaboxManifest,
      },
      registry: () => ({}) as never,
    };
    owner.setOnlineMachines(['m-host']);
    await owner.update([...builtins, hostMachineHalf as never]);
    reads.publish({
      machines: [
        {
          machine: { workspaceId: workspace, machineId: 'm-host' } as never,
          name: 'DESKTOP-HOST',
          presence: 'online',
          agentConfigs: [],
        },
        {
          machine: { workspaceId: workspace, machineId: 'm-sandbox' } as never,
          name: 'instabox-lody-wake01',
          presence: 'offline',
          agentConfigs: [],
        },
        {
          machine: { workspaceId: workspace, machineId: 'm-other' } as never,
          name: 'OTHER-BOX',
          presence: 'offline',
          agentConfigs: [],
        },
      ],
      plugins: [
        {
          pluginId: 'instabox',
          title: 'InstaBox sandboxes',
          version: '0.1.2',
          enabled: true,
          state: 'running',
          clientDigest: '',
          machine: { workspaceId: workspace, machineId: 'm-host' } as never,
        },
      ],
    });
    await act(async () =>
      root.render(
        withTestI18n(
          <PluginSidebar workspaceId={workspace}>
            <div />
          </PluginSidebar>,
          i18n
        )
      )
    );
    await act(async () => {
      messageSubmitted(workspace, {
        id: 's-other' as never,
        machineId: 'm-other' as never,
        project: undefined,
      });
      await Promise.resolve();
    });
    expect(wakeCalls).toBe(0);

    await act(async () => {
      messageSubmitted(workspace, {
        id: 's-sbx' as never,
        machineId: 'm-sandbox' as never,
        project: undefined,
      });
      await Promise.resolve();
    });
    expect(wakeCalls).toBe(1);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    await owner.close();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
  }
});

it('auto-mints a pairing token on InstaBox create and reconnect without asking for a stored token', async () => {
  const { createStore, Provider: JotaiProvider } = await import('jotai');
  const { createLocalPlatformProvider, createStaticStore } = await import('@lody/platform');
  const { PlatformContext } = await import('@lody/platform/react');
  const { authTokenAtom } = await import('../src/atoms/runtime');
  const { installCloudHttpPort } = await import('../src/lib/cloud-http-port');
  const { WorkspaceClientPlugins } = await import('../src/plugins/client-host-provider');
  const { builtinClientCatalog, setBuiltinClientPluginEnabled } =
    await import('../src/plugins/builtins/catalog');
  const { createWorkspacePluginRegistry } =
    await import('../src/plugins/workspace-plugin-registry');
  const { WorkspacePluginReads } = await import('../src/plugins/workspace-client');
  const { PluginInstallationSettings } = await import('../src/plugins/shell-surfaces');
  const { createTestI18n, withTestI18n } = await import('./test-i18n');

  const workspace = 'ws-instabox-autopair-test';
  setBuiltinClientPluginEnabled(workspace, 'instabox', true);
  const owner = new WorkspaceClientPlugins(workspace, 'instabox-autopair');
  const reads = new WorkspacePluginReads(workspace);
  const i18n = createTestI18n();
  const store = createStore();
  store.set(authTokenAtom, 'session-token-test');
  const basePlatform = createLocalPlatformProvider({
    session: createStaticStore({ status: 'authenticated', user: { id: 'u1', name: 'User' } }),
    workspaces: createStaticStore({
      status: 'ready',
      workspaces: [{ id: workspace, name: 'Test', slug: 'test', role: 'owner' }],
      activeWorkspaceId: workspace,
    }),
  });
  const cloudPlatform = {
    ...basePlatform,
    capabilities: {
      has: (cap: Parameters<typeof basePlatform.capabilities.has>[0]) =>
        cap === 'remoteMachines' || basePlatform.capabilities.has(cap),
    },
    cloudHttp: {
      authSiteUrl: () => 'https://auth.example.test',
      webSiteUrl: () => 'https://app.example.test',
      mcpGatewayUrl: () => null,
    },
  };
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
    .IS_REACT_ACT_ENVIRONMENT;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const uninstallCloudHttp = installCloudHttpPort({
    authBaseUrl: 'https://auth.example.test',
    serverBaseUrl: 'https://app.example.test',
  });
  const originalFetch = globalThis.fetch;
  let pairSeq = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/api/cli/machine-pairing/create')) {
      pairSeq += 1;
      return new Response(
        JSON.stringify({
          request: { id: `req-${pairSeq}`, status: 'pending', expiresAt: Date.now() + 60_000 },
          token: `lody_pair_auto_${pairSeq}`,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    throw new Error('unexpected fetch ' + url);
  }) as typeof fetch;

  const provisionInputs: unknown[] = [];
  const installInputs: unknown[] = [];
  let sandbox: { sandboxId: string; name: string; state: 'running'; ready: boolean } | null = null;
  try {
    const builtins = builtinClientCatalog(workspace, 'm-online', (entry) =>
      createWorkspacePluginRegistry(entry, reads, owner)
    );
    const instaboxManifest = builtins.find((item) => item.pluginId === 'instabox')!.dev.manifest;
    const onlineMachineHalf = {
      workspaceId: workspace,
      sourceKey: 'machine:m-online' as const,
      machineId: 'm-online',
      pluginId: 'instabox',
      digest: '',
      enabled: true,
      inspection: { preferences: { templateId: 'agent-browser' }, configured: ['apiKey'] },
      setSecret: async () => {},
      control: async () => {},
      machinePort: {
        call: async (_method: string, descriptorId: string, _target: unknown, input: unknown) => {
          if (descriptorId === 'templates') {
            return {
              configured: true,
              configuredTemplateId: 'agent-browser',
              templates: [{ id: 'agent-browser', creatable: true, default: true }],
            };
          }
          if (descriptorId === 'provision') {
            provisionInputs.push(input);
            sandbox = {
              sandboxId: 'm_auto1',
              name: 'lody-auto01',
              state: 'running',
              ready: true,
            };
            return { configured: true, sandbox };
          }
          if (descriptorId === 'installDaemon') {
            installInputs.push(input);
            return { exitCode: 0, output: 'Installed and connected.' };
          }
          return { configured: true, sandbox };
        },
      },
      dev: {
        workspaceId: workspace,
        machineId: 'm-online',
        owner: true,
        manifest: instaboxManifest,
      },
      registry: () => ({}) as never,
    };
    owner.setOnlineMachines(['m-online']);
    await owner.update([...builtins, onlineMachineHalf as never]);
    reads.publish({
      machines: [
        {
          machine: { workspaceId: workspace, machineId: 'm-online' } as never,
          name: 'DESKTOP-ONLINE',
          presence: 'online',
          agentConfigs: [],
        },
      ],
      plugins: [
        {
          pluginId: 'instabox',
          title: 'InstaBox sandboxes',
          version: '0.1.2',
          enabled: true,
          state: 'running',
          clientDigest: '',
          machine: { workspaceId: workspace, machineId: 'm-online' } as never,
        },
      ],
    });
    const entry = owner
      .installations()
      .find((item) => item.pluginId === 'instabox' && item.sourceKey === 'workspace')!;
    await act(async () =>
      root.render(
        <PlatformContext.Provider value={cloudPlatform as never}>
          <JotaiProvider store={store}>
            {withTestI18n(<PluginInstallationSettings entry={entry} />, i18n)}
          </JotaiProvider>
        </PlatformContext.Provider>
      )
    );

    // Primary config should not clutter the user with a one-time pairing token input.
    expect(container.textContent).not.toContain('Machine pairing token');

    const createButton = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.trim() === 'Create'
    )!;
    expect(createButton).toBeDefined();
    await act(async () => {
      createButton.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(provisionInputs).toEqual([
      { templateId: 'agent-browser', registrationToken: 'lody_pair_auto_1' },
    ]);
    // After creation, the sandbox is running but not online in machines yet -> Connect Lody is directly visible.
    const connectButton = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.trim() === 'Connect Lody'
    )!;
    expect(connectButton).toBeDefined();
    await act(async () => {
      connectButton.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(installInputs).toContainEqual({ registrationToken: 'lody_pair_auto_2' });
  } finally {
    uninstallCloudHttp();
    globalThis.fetch = originalFetch;
    await act(async () => root.unmount());
    container.remove();
    await owner.close();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
  }
});

it('surfaces a built-in extension settings page on the workspace installation that contributes it', async () => {
  const { WorkspaceClientPlugins } = await import('../src/plugins/client-host-provider');
  const { builtinClientCatalog, setBuiltinClientPluginEnabled } =
    await import('../src/plugins/builtins/catalog');
  const { createWorkspacePluginRegistry } =
    await import('../src/plugins/workspace-plugin-registry');
  const { WorkspacePluginReads } = await import('../src/plugins/workspace-client');
  const { installationSettingsSlots } = await import('../src/plugins/shell-surfaces');

  const workspace = 'ws-instabox-settings-test';
  setBuiltinClientPluginEnabled(workspace, 'instabox', true);
  const owner = new WorkspaceClientPlugins(workspace, 'instabox-settings');
  const reads = new WorkspacePluginReads(workspace);
  try {
    await owner.update(
      builtinClientCatalog(workspace, 'm', (entry) =>
        createWorkspacePluginRegistry(entry, reads, owner)
      )
    );
    const entry = owner.installations().find((item) => item.pluginId === 'instabox')!;
    /** A workspace installation only renders workspace-bound pages, so the extension's
     * configuration has to be reachable through this list. */
    expect(installationSettingsSlots(entry).map((slot) => slot.id)).toContain('instabox');
  } finally {
    await owner.close();
  }
});

it('mounts workspace settings without a machine and restricts machine and project settings to their targets', async () => {
  const { scopedSlots, PluginInstallationSettings, ProjectPluginSettings } =
    await import('../src/plugins/shell-surfaces');
  const scope = new AbortController();
  const source = (key: string) =>
    surfaceSourceKey({ pluginId: 'example', sourceKey: key, digest: 'v1' });
  const add = (key: string, machine: string) =>
    scopedSlots('ws', source(key), {} as never, scope.signal, machine, undefined, 'example', '1.0');
  add('workspace', 'workspace')(
    'workspaceSettings',
    'preferences',
    (props: { workspace: { workspaceId: string } }) => (
      <output>{props.workspace.workspaceId}</output>
    )
  );
  const machine = add('machine:b', 'b');
  machine('settings', 'connection', (props: { machine: { machineId: string } }) => (
    <output>{props.machine.machineId}</output>
  ));
  machine('projectSettings', 'rules', (props: { project: { projectId: string } }) => (
    <output>{props.project.projectId}</output>
  ));
  const el = document.createElement('div');
  const root = createRoot(el);
  const entry = (key: string, id: string) =>
    ({
      sourceKey: key,
      dev: { machineId: id, manifest: { version: '1.0' } },
      workspaceId: 'ws',
      pluginId: 'example',
      digest: 'v1',
    }) as never;
  try {
    await act(async () =>
      root.render(<PluginInstallationSettings entry={entry('workspace', 'workspace')} />)
    );
    expect(el.textContent).toBe('ws');
    await act(async () =>
      root.render(
        <>
          <PluginInstallationSettings entry={entry('machine:b', 'b')} />
          <ProjectPluginSettings workspaceId="ws" machineId="a" projectId="wrong" />
          <ProjectPluginSettings workspaceId="ws" machineId="b" projectId="right" />
        </>
      )
    );
    expect([...el.querySelectorAll('output')].map((n) => n.textContent).sort()).toEqual([
      'b',
      'right',
      'ws',
    ]);
    await act(async () => scope.abort());
    expect(el.textContent).toBe('');
  } finally {
    await act(async () => root.unmount());
    scope.abort();
  }
});

it('surfaces unfinished work separately from failed cleanup and wires recovery actions in PluginInspector', async () => {
  await import('../src/i18n');
  const { PluginInspector } = await import('../src/components/settings/plugin-inspector');
  const { pluginManifestSchema } = await import('@lody/shared/plugins/manifest-schema');

  const manifest = pluginManifestSchema.parse({
    id: 'workflow-monitor',
    sdk: '^1.0.0',
    version: '1.0.0',
    title: 'Workflow Monitor',
    machine: 'internal',
  });
  const actions: string[] = [];
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);

  const findButton = (text: string) =>
    [...container.querySelectorAll('button')].find((b) => b.textContent?.includes(text));

  try {
    await act(async () =>
      root.render(
        <PluginInspector
          canControl
          perform={async (action) => {
            actions.push(action);
          }}
          inspection={{
            manifest,
            lifecycle: 'Stopping',
            phase: 'draining',
            registrations: ['event: session.turn.completed'],
            pendingWork: ['event: session.turn.completed'],
            restartBlocker: { code: 'pending_work' },
            recoveryActions: ['wait_pending_work', 'restart_daemon'],
            diagnostics: [],
            logs: ['2026-12-05T10:00:00.000Z [stop] Stopping generation #1'],
            preferences: {},
            configured: [],
          }}
        />
      )
    );
    expect(container.querySelector('[data-phase="draining"]')).not.toBeNull();
    expect(container.textContent).toContain('event: session.turn.completed');
    expect(findButton('Reload')?.disabled).toBe(true);
    const refreshBtn = findButton('Refresh status');
    expect(refreshBtn?.disabled).toBe(false);
    await act(async () => {
      refreshBtn?.click();
    });
    expect(actions).toEqual(['inspect']);

    await act(async () =>
      root.render(
        <PluginInspector
          canControl
          perform={async (action) => {
            actions.push(action);
          }}
          inspection={{
            manifest,
            lifecycle: 'Faulted',
            phase: 'cleanup_failed',
            registrations: [],
            pendingWork: [],
            lastError: {
              stage: 'cleanup',
              message: 'SQLite lock busy',
              at: '2026-12-05T10:01:00.000Z',
            },
            restartBlocker: { code: 'cleanup_failed' },
            recoveryActions: ['reload', 'disable', 'restart_daemon'],
            diagnostics: ['[cleanup] SQLite lock busy'],
            logs: ['2026-12-05T10:01:00.000Z [cleanup] Cleanup failed: SQLite lock busy'],
            preferences: {},
            configured: [],
          }}
        />
      )
    );
    expect(container.querySelector('[data-phase="cleanup_failed"]')).not.toBeNull();
    expect(container.textContent).toContain('SQLite lock busy');
    const retryReload = findButton('Retry cleanup & reload');
    const retryDisable = findButton('Retry cleanup & disable');
    expect(retryReload?.disabled).toBe(false);
    expect(retryDisable?.disabled).toBe(false);
    await act(async () => {
      retryReload?.click();
    });
    expect(actions).toEqual(['inspect', 'reload']);

    await act(async () =>
      root.render(
        <PluginInspector
          canControl
          perform={async (action) => {
            actions.push(action);
          }}
          inspection={{
            manifest,
            lifecycle: 'Faulted',
            phase: 'cleanup_failed',
            registrations: [],
            pendingWork: [],
            lastError: {
              stage: 'cleanup',
              message: 'Orphaned handle',
              at: '2026-12-05T10:02:00.000Z',
            },
            restartBlocker: { code: 'retired_cleanup_failed' },
            recoveryActions: ['restart_daemon'],
            diagnostics: [],
            logs: [],
            preferences: {},
            configured: [],
          }}
        />
      )
    );
    expect(findButton('Reload')?.disabled).toBe(true);
    expect(findButton('Disable')?.disabled).toBe(true);
    expect(container.textContent).toContain('daemon');
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it('writes a setup field the plugin has not stored, then only the fields a reader edited', async () => {
  await import('../src/i18n');
  const { PluginInspector } = await import('../src/components/settings/plugin-inspector');
  const { pluginManifestSchema } = await import('@lody/shared/plugins/manifest-schema');
  const manifest = pluginManifestSchema.parse({
    id: 'workflow-monitor',
    sdk: '^1.0.0',
    version: '1.0.0',
    title: 'Workflow Monitor',
    machine: 'internal',
    config: {
      endpoint: { type: 'string', label: 'Endpoint', scope: 'client' },
      verbose: { type: 'boolean', label: 'Verbose', scope: 'client' },
    },
  });
  const writes: Array<{ action: string; changes?: Record<string, unknown> }> = [];
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const renderInspector = (overrides: {
    configured?: string[];
    preferences?: Record<string, string | boolean>;
  }) =>
    root.render(
      <PluginInspector
        canControl
        perform={async (action, changes) => {
          writes.push({ action, changes });
        }}
        inspection={{
          manifest,
          lifecycle: 'Stopped',
          registrations: [],
          diagnostics: [],
          logs: [],
          preferences: {},
          configured: [],
          ...overrides,
        }}
      />
    );
  const button = (text: string) =>
    [...document.querySelectorAll('button')].find((node) => node.textContent?.trim() === text);
  const submit = async () => {
    const form = document.querySelector('form')!;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
  };
  try {
    await act(async () => renderInspector({}));
    await act(async () => button('Configure')?.click());
    expect(document.body.textContent).toContain('Configuration');
    // A field the machine never stored is stated, so its default reaches the plugin.
    await submit();
    expect(writes).toEqual([{ action: 'configure', changes: { verbose: false } }]);

    writes.length = 0;
    await act(async () =>
      renderInspector({ configured: ['verbose'], preferences: { verbose: true } })
    );
    await act(async () => button('Configure')?.click());
    const endpoint = document.querySelector<HTMLInputElement>('input[id="plugin-setup-endpoint"]')!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setValue.call(endpoint, 'https://example.test');
      endpoint.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await submit();
    // The stored switch keeps its value: only the edited field is written.
    expect(writes).toEqual([
      { action: 'configure', changes: { endpoint: 'https://example.test' } },
    ]);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it('renders plugin cards with author/stage badges, toggles host switch, and opens preferences dialog with secondary switch', async () => {
  await import('../src/i18n');
  const { Provider, createStore } = await import('jotai');
  const { developerModeEnabledAtom, internalExtensionsBetaEnabledAtom } =
    await import('../src/atoms/settings');
  const { PluginsSettings } = await import('../src/components/settings/plugin-inspector');
  const { WorkspaceClientPlugins, WorkspaceClientPluginsContext } =
    await import('../src/plugins/client-host-provider');
  const { builtinClientCatalog, setBuiltinClientPluginEnabled } =
    await import('../src/plugins/builtins/catalog');
  const { createWorkspacePluginRegistry } =
    await import('../src/plugins/workspace-plugin-registry');
  const { WorkspacePluginReads } = await import('../src/plugins/workspace-client');

  const workspace = 'ws-plugins-ui-test';
  setBuiltinClientPluginEnabled(workspace, 'inline-attachments', true);
  const store = createStore();
  store.set(developerModeEnabledAtom, true);
  store.set(internalExtensionsBetaEnabledAtom, true);

  const owner = new WorkspaceClientPlugins(workspace, 'ui-test');
  const reads = new WorkspacePluginReads(workspace);
  const entries = builtinClientCatalog(workspace, 'm', (entry) =>
    createWorkspacePluginRegistry(entry, reads, owner)
  );
  await owner.update(entries);

  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);

  try {
    await act(async () =>
      root.render(
        <Provider store={store}>
          <WorkspaceClientPluginsContext.Provider value={owner}>
            <PluginsSettings machineId="m" />
          </WorkspaceClientPluginsContext.Provider>
        </Provider>
      )
    );

    const inlineCard = container.querySelector<HTMLElement>(
      '[data-plugin-card="inline-attachments"]'
    );
    expect(inlineCard).not.toBeNull();
    expect(inlineCard?.getAttribute('data-plugin-enabled')).toBe('true');
    expect(inlineCard?.textContent).toContain('Inline Attachments');
    expect(inlineCard?.textContent).toContain('@wibus');
    expect(inlineCard?.textContent).toContain('Experimental');

    const worktreesCard = container.querySelector<HTMLElement>('[data-plugin-card="worktrees"]');
    expect(worktreesCard?.textContent).toContain('Lody');
    expect(worktreesCard?.textContent).toContain('Internal');

    const pulseCard = container.querySelector<HTMLElement>('[data-plugin-card="pulse"]');
    expect(pulseCard).not.toBeNull();
    expect(pulseCard?.getAttribute('data-plugin-enabled')).toBe('false');

    // Toggle the host-level master Switch OFF directly on the card
    const hostSwitch = container.querySelector<HTMLElement>(
      '[data-plugin-host-switch="inline-attachments"]'
    );
    expect(hostSwitch).not.toBeNull();
    await act(async () => {
      hostSwitch?.click();
    });
    expect(inlineCard?.getAttribute('data-plugin-enabled')).toBe('false');

    // Toggle the host-level master Switch back ON, then drill down in-pane (no stacked modal Dialog)
    await act(async () => {
      hostSwitch?.click();
    });
    expect(inlineCard?.getAttribute('data-plugin-enabled')).toBe('true');

    const mainButton = inlineCard?.querySelector('button');
    await act(async () => {
      mainButton?.click();
    });

    expect(document.body.querySelector('[data-lody-dialog-content]')).toBeNull();
    expect(
      container.querySelector('[data-plugin-detail-host-switch="inline-attachments"]')
    ).not.toBeNull();
    // Single host switch + declarative workspace preferences (no redundant inner enable switch or daemon inspector)
    expect(container.textContent).toContain('Enabled in workspace');
    expect(container.textContent).toContain('Auto-insert at cursor');
    expect(container.textContent).not.toContain('Enable inline attachment');
    expect(container.querySelector('[data-phase]')).toBeNull();

    // Navigate Back to the catalog list and verify filter + search + Clear filter recovery
    const backButton = [...container.querySelectorAll<HTMLButtonElement>('button')].find((btn) =>
      btn.textContent?.includes('Back')
    );
    expect(backButton).toBeDefined();
    await act(async () => {
      backButton?.click();
    });

    const enabledFilter = [...container.querySelectorAll<HTMLButtonElement>('button')].find((btn) =>
      btn.textContent?.includes('Enabled')
    );
    expect(enabledFilter).toBeDefined();
    await act(async () => {
      enabledFilter?.click();
    });
    expect(enabledFilter?.getAttribute('aria-pressed')).toBe('true');

    const searchInput = container.querySelector<HTMLInputElement>('input[type="search"]');
    expect(searchInput).not.toBeNull();
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setValue.call(searchInput, 'no-such-plugin-xyz');
      searchInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container.textContent).toContain('No plugins match the current filter.');

    const clearFilter = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.trim() === 'Clear filter'
    );
    expect(clearFilter).toBeDefined();
    await act(async () => {
      clearFilter?.click();
    });
    expect(searchInput?.value).toBe('');
    const allFilter = [...container.querySelectorAll<HTMLButtonElement>('button')].find((btn) =>
      btn.textContent?.includes('All')
    );
    expect(allFilter?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('[data-plugin-card="inline-attachments"]')).not.toBeNull();
    expect(container.querySelector('[data-plugin-card="pulse"]')).not.toBeNull();
  } finally {
    setBuiltinClientPluginEnabled(workspace, 'inline-attachments', false);
    await act(async () => root.unmount());
    container.remove();
    await owner.close();
  }
});

it('renders machine plugins in pending_configuration, start_failed, and faulted as ON, dispatches disable on toggle off, and writes secrets before enable on Set up', async () => {
  await import('../src/i18n');
  const { Provider, createStore } = await import('jotai');
  const { Toast } = await import('@lody/ui');
  const { pluginManifestSchema } = await import('@lody/shared/plugins/manifest-schema');
  const { developerModeEnabledAtom, internalExtensionsBetaEnabledAtom } =
    await import('../src/atoms/settings');
  const { PluginsSettings } = await import('../src/components/settings/plugin-inspector');
  const { toast, toastManager } = await import('../src/lib/toast');
  const { AuthenticatedConvexContext } = await import('../src/hooks/use-authenticated-convex');
  const { WorkspaceClientPlugins, WorkspaceClientPluginsContext } =
    await import('../src/plugins/client-host-provider');
  const { SettingsStoryProviders } = await import('../src/stories/settings-story-shell');

  const convexAuth = {
    authSessionId: 'violation-10a-session',
    isAuthenticated: false,
    isLoading: false,
    isRecovering: false,
    confirmedUnauthenticated: false,
    claimAutomaticCommand: () => false,
    requestAuthRecovery: () => {},
  };

  const workspace = 'ws-violation-10a-test';
  const store = createStore();
  store.set(developerModeEnabledAtom, true);
  store.set(internalExtensionsBetaEnabledAtom, true);
  const owner = new WorkspaceClientPlugins(workspace, 'violation-10a');

  const calls: Array<
    | { kind: 'control'; pluginId: string; action: string; changes?: Record<string, unknown> }
    | { kind: 'secret'; pluginId: string; key: string; value: string }
  > = [];

  const makeMachineEntry = (
    id: string,
    title: string,
    phase: 'pending_configuration' | 'start_failed' | 'faulted',
    options?: { failDisable?: boolean }
  ) => {
    const manifest = pluginManifestSchema.parse({
      id,
      sdk: '^1.0.0',
      version: '1.0.0',
      title,
      machine: 'internal',
      config: {
        apiKey: { type: 'secret', label: 'API Key', scope: 'machine', required: true },
        endpoint: { type: 'string', label: 'Endpoint URL', scope: 'both', required: true },
      },
    });
    const baseInspection = {
      lifecycle: phase === 'pending_configuration' ? 'PendingConfiguration' : 'Faulted',
      phase,
      registrations: [] as readonly string[],
      diagnostics: [] as readonly string[],
      logs: [] as readonly string[],
      preferences: phase === 'pending_configuration' ? {} : { endpoint: 'https://broken.test' },
      configured: phase === 'pending_configuration' ? [] : ['apiKey', 'endpoint'],
    };
    return {
      workspaceId: workspace,
      machineId: 'm-1',
      sourceKey: 'machine:m-1' as const,
      pluginId: id,
      digest: 'v1',
      // Mirrors plugin-registry.ts wire `enabled: item.enabled && !item.pendingConfiguration`.
      enabled: phase !== 'pending_configuration',
      dev: {
        workspaceId: workspace,
        machineId: 'm-1',
        owner: true,
        manifest,
      },
      inspection: baseInspection,
      registry: () => ({}) as never,
      setSecret: async (fieldKey: string, value: string) => {
        calls.push({ kind: 'secret', pluginId: id, key: fieldKey, value });
        return {
          ...baseInspection,
          configured: [...new Set([...baseInspection.configured, fieldKey])],
        };
      },
      control: async (action: string, changes?: Record<string, unknown>) => {
        calls.push({ kind: 'control', pluginId: id, action, changes });
        if (action === 'disable' && options?.failDisable) {
          throw new Error('Daemon transport unreachable');
        }
        if (action === 'disable') {
          return { ...baseInspection, lifecycle: 'Disabled', phase: 'disabled' as const };
        }
        if (action === 'enable') {
          return {
            ...baseInspection,
            lifecycle: 'Running',
            phase: 'running' as const,
            preferences: { ...baseInspection.preferences, ...(changes as Record<string, string>) },
            configured: ['apiKey', 'endpoint'],
          };
        }
        return baseInspection;
      },
    };
  };

  await owner.update([
    makeMachineEntry('ext-pending', 'Pending Setup Ext', 'pending_configuration'),
    makeMachineEntry('ext-start-failed', 'Start Failed Ext', 'start_failed'),
    makeMachineEntry('ext-faulted', 'Faulted Ext', 'faulted', { failDisable: true }),
  ]);

  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);

  try {
    await act(async () =>
      root.render(
        <SettingsStoryProviders>
          <AuthenticatedConvexContext.Provider value={convexAuth}>
            <Provider store={store}>
              <Toast.Provider manager={toastManager}>
                <WorkspaceClientPluginsContext.Provider value={owner}>
                  <PluginsSettings machineId="m-1" />
                </WorkspaceClientPluginsContext.Provider>
              </Toast.Provider>
            </Provider>
          </AuthenticatedConvexContext.Provider>
        </SettingsStoryProviders>
      )
    );

    // 1. All three non-disabled phases render host switches as ON (`data-plugin-enabled="true"`).
    for (const id of ['ext-pending', 'ext-start-failed', 'ext-faulted']) {
      const card = container.querySelector<HTMLElement>(`[data-plugin-card="${id}"]`);
      expect(card?.getAttribute('data-plugin-enabled')).toBe('true');
    }

    // 2. Clicking the switch on `start_failed` dispatches `disable` (not `enable`).
    await act(async () => {
      container
        .querySelector<HTMLElement>('[data-plugin-host-switch="ext-start-failed"]')
        ?.click();
    });
    expect(calls).toEqual([
      { kind: 'control', pluginId: 'ext-start-failed', action: 'disable', changes: undefined },
    ]);
    expect(
      container
        .querySelector<HTMLElement>('[data-plugin-card="ext-start-failed"]')
        ?.getAttribute('data-plugin-enabled')
    ).toBe('false');

    // 3. Clicking the switch on `faulted` when disable fails refreshes inspection and reports a toast without opening a modal.
    calls.length = 0;
    await act(async () => {
      container.querySelector<HTMLElement>('[data-plugin-host-switch="ext-faulted"]')?.click();
    });
    expect(calls).toEqual([
      { kind: 'control', pluginId: 'ext-faulted', action: 'disable', changes: undefined },
      { kind: 'control', pluginId: 'ext-faulted', action: 'inspect', changes: undefined },
    ]);
    expect(document.body.querySelector('[data-lody-dialog-content]')).toBeNull();
    expect(document.body.textContent).toContain('Daemon transport unreachable');

    // 4. Clicking the switch on `pending_configuration` dispatches `disable`; re-seed it to test "Set up".
    calls.length = 0;
    await act(async () => {
      container.querySelector<HTMLElement>('[data-plugin-host-switch="ext-pending"]')?.click();
    });
    expect(calls).toEqual([
      { kind: 'control', pluginId: 'ext-pending', action: 'disable', changes: undefined },
    ]);

    calls.length = 0;
    await act(async () => {
      await owner.update([
        makeMachineEntry('ext-pending', 'Pending Setup Ext', 'pending_configuration'),
      ]);
    });

    const pendingCard = container.querySelector<HTMLElement>('[data-plugin-card="ext-pending"]')!;
    const setUpBtn = [...pendingCard.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.trim() === 'Set up'
    );
    expect(setUpBtn).toBeDefined();
    await act(async () => {
      setUpBtn?.click();
    });

    // Drills down in-pane with inline setup form expanded and no redundant "Enable" button.
    expect(document.body.querySelector('[data-lody-dialog-content]')).toBeNull();
    const buttonLabels = [...container.querySelectorAll<HTMLButtonElement>('button')].map((b) =>
      b.textContent?.trim()
    );
    expect(buttonLabels).toContain('Complete setup');
    expect(buttonLabels).not.toContain('Enable');

    const apiKeyInput = container.querySelector<HTMLInputElement>('input[id="plugin-setup-apiKey"]')!;
    const endpointInput = container.querySelector<HTMLInputElement>(
      'input[id="plugin-setup-endpoint"]'
    )!;
    expect(apiKeyInput).not.toBeNull();
    expect(endpointInput).not.toBeNull();

    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setValue.call(apiKeyInput, 'ibk_live_secret');
      apiKeyInput.dispatchEvent(new Event('input', { bubbles: true }));
      setValue.call(endpointInput, 'https://api.example.test');
      endpointInput.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const form = container.querySelector('form')!;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    // Secret is written via `setSecret` BEFORE `control('enable')`, and never leaked into `changes`.
    expect(calls).toEqual([
      { kind: 'secret', pluginId: 'ext-pending', key: 'apiKey', value: 'ibk_live_secret' },
      {
        kind: 'control',
        pluginId: 'ext-pending',
        action: 'enable',
        changes: { endpoint: 'https://api.example.test' },
      },
    ]);

    // Opening Configure afterwards edits secrets via dedicated `setSecret` row, never `control('configure')`.
    calls.length = 0;
    const configureBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.trim() === 'Configure'
    )!;
    await act(async () => {
      configureBtn.click();
    });
    const configureSecretInput = container.querySelector<HTMLInputElement>(
      'input[id="plugin-setup-apiKey"]'
    )!;
    await act(async () => {
      setValue.call(configureSecretInput, 'ibk_rotated_secret');
      configureSecretInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const configureForm = container.querySelector('form')!;
    await act(async () => {
      configureForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    // Form submit only ran `configure` with non-secret changes (empty `{}`), never `apiKey`.
    expect(calls).toEqual([
      { kind: 'control', pluginId: 'ext-pending', action: 'configure', changes: {} },
    ]);

    // Clicking the dedicated secret row's Save button routes exclusively through `setSecret`.
    calls.length = 0;
    await act(async () => {
      configureBtn.click();
    });
    const reopenedSecretInput = container.querySelector<HTMLInputElement>(
      'input[id="plugin-setup-apiKey"]'
    )!;
    await act(async () => {
      setValue.call(reopenedSecretInput, 'ibk_rotated_secret');
      reopenedSecretInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const secretSaveBtn = [
      ...container.querySelectorAll<HTMLButtonElement>('form button[type="button"]'),
    ].find((btn) => btn.textContent?.trim() === 'Save')!;
    expect(secretSaveBtn).toBeDefined();
    await act(async () => {
      secretSaveBtn.click();
    });
    expect(calls).toEqual([
      { kind: 'secret', pluginId: 'ext-pending', key: 'apiKey', value: 'ibk_rotated_secret' },
    ]);
  } finally {
    act(() => toast.dismiss());
    await act(async () => root.unmount());
    container.remove();
    await owner.close();
  }
});

it('drills down via SettingsPageBreadcrumb preserving filter/search on Back and preserves parent machine breadcrumbs in MachinePluginSettings', async () => {
  await import('../src/i18n');
  const { useState } = await import('react');
  const { Provider, createStore } = await import('jotai');
  const { developerModeEnabledAtom, internalExtensionsBetaEnabledAtom } =
    await import('../src/atoms/settings');
  const { MachinePluginSettings, PluginsSettings } =
    await import('../src/components/settings/plugin-inspector');
  const { SettingsPageBreadcrumb, SettingsPaneHeaderProvider } =
    await import('../src/components/settings/settings-page-header');
  const { builtinClientCatalog, setBuiltinClientPluginEnabled } =
    await import('../src/plugins/builtins/catalog');
  const { WorkspaceClientPlugins, WorkspaceClientPluginsContext } =
    await import('../src/plugins/client-host-provider');
  const { WorkspacePluginReads } = await import('../src/plugins/workspace-client');
  const { createWorkspacePluginRegistry } =
    await import('../src/plugins/workspace-plugin-registry');
  const { SettingsStoryProviders } = await import('../src/stories/settings-story-shell');

  const workspace = 'ws-drilldown-breadcrumb-test';
  setBuiltinClientPluginEnabled(workspace, 'inline-attachments', true);
  setBuiltinClientPluginEnabled(workspace, 'worktrees', true);
  const store = createStore();
  store.set(developerModeEnabledAtom, true);
  store.set(internalExtensionsBetaEnabledAtom, true);

  const owner = new WorkspaceClientPlugins(workspace, 'breadcrumb-test');
  const reads = new WorkspacePluginReads(workspace);
  await owner.update(
    builtinClientCatalog(workspace, 'm-1', (entry) =>
      createWorkspacePluginRegistry(entry, reads, owner)
    )
  );

  function SettingsPaneShell({
    parentLabel,
    children,
  }: {
    parentLabel: string;
    children: import('react').ReactNode;
  }) {
    const [breadcrumbEl, setBreadcrumbEl] = useState<HTMLElement | null>(null);
    const [actionsEl, setActionsEl] = useState<HTMLElement | null>(null);
    const [leadEl, setLeadEl] = useState<HTMLElement | null>(null);
    const [paneEl, setPaneEl] = useState<HTMLElement | null>(null);
    return (
      <div ref={setPaneEl}>
        <header>
          <div data-testid="pane-breadcrumb-slot" ref={setBreadcrumbEl} />
          <div ref={setActionsEl} />
          <p ref={setLeadEl} />
        </header>
        <SettingsPaneHeaderProvider
          value={{
            breadcrumb: breadcrumbEl,
            actions: actionsEl,
            lead: leadEl,
            pane: paneEl,
            parentLabel,
          }}
        >
          {children}
        </SettingsPaneHeaderProvider>
      </div>
    );
  }

  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);

  try {
    // 1. Desktop Plugins tab (`!machineId` + `inSettingsPane`): portals breadcrumb & retains filter/search on Back.
    await act(async () =>
      root.render(
        <SettingsStoryProviders>
          <Provider store={store}>
            <WorkspaceClientPluginsContext.Provider value={owner}>
              <SettingsPaneShell parentLabel="Plugins">
                <PluginsSettings />
              </SettingsPaneShell>
            </WorkspaceClientPluginsContext.Provider>
          </Provider>
        </SettingsStoryProviders>
      )
    );

    const enabledPill = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Enabled')
    )!;
    await act(async () => {
      enabledPill.click();
    });
    const searchInput = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setValue.call(searchInput, 'Inline');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container.querySelector('[data-plugin-card="inline-attachments"]')).not.toBeNull();
    expect(container.querySelector('[data-plugin-card="worktrees"]')).toBeNull();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-plugin-card="inline-attachments"] button')
        ?.click();
    });
    expect(document.body.querySelector('[data-lody-dialog-content]')).toBeNull();
    const breadcrumbSlot = container.querySelector<HTMLElement>(
      '[data-testid="pane-breadcrumb-slot"]'
    )!;
    expect(breadcrumbSlot.textContent).toContain('Plugins');
    expect(breadcrumbSlot.textContent).toContain('Inline Attachments');

    // Click the breadcrumb parent button ("Plugins") to return to the filtered list.
    const breadcrumbBack = breadcrumbSlot.querySelector<HTMLButtonElement>('button')!;
    await act(async () => {
      breadcrumbBack.click();
    });

    const restoredSearch = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    expect(restoredSearch.value).toBe('Inline');
    const restoredEnabledPill = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.includes('Enabled')
    )!;
    expect(restoredEnabledPill.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('[data-plugin-card="inline-attachments"]')).not.toBeNull();
    expect(container.querySelector('[data-plugin-card="worktrees"]')).toBeNull();

    // 2. MachinePluginSettings inside MachineDetailPane (`machineId` set): never clobbers parent breadcrumb.
    let parentBackCount = 0;
    await act(async () =>
      root.render(
        <SettingsStoryProviders>
          <Provider store={store}>
            <WorkspaceClientPluginsContext.Provider value={owner}>
              <SettingsPaneShell parentLabel="Machines">
                <SettingsPageBreadcrumb
                  label="Mac Studio"
                  onBack={() => {
                    parentBackCount += 1;
                  }}
                />
                <MachinePluginSettings machineId="m-1" />
              </SettingsPaneShell>
            </WorkspaceClientPluginsContext.Provider>
          </Provider>
        </SettingsStoryProviders>
      )
    );

    const machineBreadcrumb = container.querySelector<HTMLElement>(
      '[data-testid="pane-breadcrumb-slot"]'
    )!;
    expect(machineBreadcrumb.textContent).toContain('Mac Studio');

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-plugin-card="inline-attachments"] button')
        ?.click();
    });
    expect(document.body.querySelector('[data-lody-dialog-content]')).toBeNull();
    // Parent breadcrumb remains single ("Machines > Mac Studio"), while inline Back navigates within machine plugins.
    expect(machineBreadcrumb.textContent).toContain('Mac Studio');
    expect(machineBreadcrumb.textContent).not.toContain('Inline Attachments');
    const inlineBack = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Back')
    )!;
    expect(inlineBack).toBeDefined();
    await act(async () => {
      inlineBack.click();
    });
    expect(parentBackCount).toBe(0);
    expect(container.querySelector('[data-plugin-card="inline-attachments"]')).not.toBeNull();
  } finally {
    setBuiltinClientPluginEnabled(workspace, 'inline-attachments', false);
    setBuiltinClientPluginEnabled(workspace, 'worktrees', false);
    await act(async () => root.unmount());
    container.remove();
    await owner.close();
  }
});

it('surfaces workspace clientDiagnostics and clears them on disable, renders multi-machine badges and localized workflow grants, and live-updates surface titles on language switch', async () => {
  const i18nextModule = await import('i18next');
  const i18next = i18nextModule.default;
  await import('../src/i18n');
  const { Provider, createStore } = await import('jotai');
  const { pluginManifestSchema } = await import('@lody/shared/plugins/manifest-schema');
  const { developerModeEnabledAtom, internalExtensionsBetaEnabledAtom } =
    await import('../src/atoms/settings');
  const { PluginsSettings } = await import('../src/components/settings/plugin-inspector');
  const { AuthenticatedConvexContext } = await import('../src/hooks/use-authenticated-convex');
  const { builtinClientCatalog, setBuiltinClientPluginEnabled } =
    await import('../src/plugins/builtins/catalog');
  const { clientDiagnostics } = await import('../src/plugins/client-diagnostics');
  const { WorkspaceClientPlugins, WorkspaceClientPluginsContext } =
    await import('../src/plugins/client-host-provider');
  const { PluginInstallationSettings, RoutedSurface } =
    await import('../src/plugins/shell-surfaces');
  const { WorkspacePluginReads } = await import('../src/plugins/workspace-client');
  const { createWorkspacePluginRegistry } =
    await import('../src/plugins/workspace-plugin-registry');
  const { SettingsStoryProviders } = await import('../src/stories/settings-story-shell');

  const workspace = 'ws-diagnostics-multimachine';
  setBuiltinClientPluginEnabled(workspace, 'worktrees', true);
  setBuiltinClientPluginEnabled(workspace, 'feedback-triage', true);
  mockedVisibleMachines.machines.set('m-mac', { id: 'm-mac', name: 'Mac Studio' });
  mockedVisibleMachines.machines.set('m-cloud', { id: 'm-cloud', name: 'Cloud Box' });

  const store = createStore();
  store.set(developerModeEnabledAtom, true);
  store.set(internalExtensionsBetaEnabledAtom, true);

  const owner = new WorkspaceClientPlugins(workspace, 'diag-multi');
  const reads = new WorkspacePluginReads(workspace);
  const builtins = builtinClientCatalog(workspace, 'm-mac', (entry) =>
    createWorkspacePluginRegistry(entry, reads, owner)
  );

  const workflowManifest = pluginManifestSchema.parse({
    id: 'sorbet-review',
    sdk: '^1.0.0',
    version: '1.2.0',
    title: 'Sorbet Reviewer',
    machine: 'internal',
    permissions: ['sessions.write', 'workflow.autonomous'],
    agentRoles: [{ id: 'reviewer', name: 'Code Reviewer', promptPath: 'roles/reviewer.md' }],
  });

  const makeMachineWorkflow = (machineId: 'm-mac' | 'm-cloud') => ({
    workspaceId: workspace,
    machineId,
    sourceKey: `machine:${machineId}` as const,
    pluginId: 'sorbet-review',
    digest: `digest-${machineId}`,
    enabled: true,
    dev: {
      workspaceId: workspace,
      machineId,
      owner: true,
      manifest: workflowManifest,
    },
    inspection: {
      lifecycle: 'Running',
      phase: 'running' as const,
      registrations: ['event: session.turn.completed'],
      diagnostics: [],
      logs: [],
      preferences: {},
      configured: [],
    },
    workflowBinding: `binding-${machineId}`,
    declaredGrant: {
      machineDigest: 'a'.repeat(64),
      targetDevice: 'b'.repeat(64),
      grant_id: '00000000-0000-4000-8000-000000000001',
      workspace_id: workspace,
      machine_id: machineId,
      issued_by_user_id: 'u-owner',
      issued_at_ms: 1_700_000_000_000,
      allowed_ops: ['sessions.create' as const],
      allowed_project_ids: '*' as const,
      allowed_role_ids: ['plugin:sorbet-review:reviewer'],
    },
    workflowApproval: async () => {},
    control: async () => ({
      lifecycle: 'Running',
      phase: 'running' as const,
      registrations: [],
      diagnostics: [],
      logs: [],
      preferences: {},
      configured: [],
    }),
    registry: () => ({}) as never,
  });

  await owner.update([
    ...builtins,
    makeMachineWorkflow('m-mac'),
    makeMachineWorkflow('m-cloud'),
  ]);

  const worktreesEntry = owner.findInstallation('workspace', 'worktrees')!;
  clientDiagnostics.report(
    worktreesEntry,
    'surface_render_crashed',
    'TypeError: worktree row render exploded'
  );

  const convexAuth = {
    authSessionId: 'diag-session',
    isAuthenticated: false,
    isLoading: false,
    isRecovering: false,
    confirmedUnauthenticated: false,
    claimAutomaticCommand: () => false,
    requestAuthRecovery: () => {},
  };

  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const previousLanguage = i18next.language;

  try {
    await act(async () =>
      root.render(
        <SettingsStoryProviders>
          <AuthenticatedConvexContext.Provider value={convexAuth}>
            <Provider store={store}>
              <WorkspaceClientPluginsContext.Provider value={owner}>
                <PluginsSettings />
              </WorkspaceClientPluginsContext.Provider>
            </Provider>
          </AuthenticatedConvexContext.Provider>
        </SettingsStoryProviders>
      )
    );

    // 1. Multi-machine workflow cards show distinct machine badges ("Mac Studio" and "Cloud Box").
    expect(container.querySelector('[data-plugin-machine-badge="m-mac"]')?.textContent).toBe(
      'Mac Studio'
    );
    expect(container.querySelector('[data-plugin-machine-badge="m-cloud"]')?.textContent).toBe(
      'Cloud Box'
    );

    // Open the Mac Studio workflow card and verify localized WorkflowApproval summary (no JSON.stringify).
    const sorbetCards = [...container.querySelectorAll<HTMLElement>('[data-plugin-card="sorbet-review"]')];
    expect(sorbetCards).toHaveLength(2);
    await act(async () => {
      sorbetCards[0]?.querySelector('button')?.click();
    });
    expect(container.textContent).toContain(
      'Active: sessions.create · Projects: All projects · Roles: Code Reviewer'
    );
    expect(container.textContent).not.toContain('["plugin:sorbet-review:reviewer"]');

    // Navigate Back and open Worktrees to verify workspace `clientDiagnostics` alert.
    const backFromSorbet = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Back')
    )!;
    await act(async () => {
      backFromSorbet.click();
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-plugin-card="worktrees"] button')?.click();
    });
    const diagAlert = container.querySelector('[data-testid="plugin-client-diagnostics"]');
    expect(diagAlert).not.toBeNull();
    expect(diagAlert?.textContent).toContain(
      'surface_render_crashed: TypeError: worktree row render exploded'
    );

    // Disabling and re-enabling Worktrees clears stale clientDiagnostics.
    await act(async () => {
      container.querySelector<HTMLElement>('[data-plugin-detail-host-switch="worktrees"]')?.click();
    });
    expect(clientDiagnostics.read(worktreesEntry)).toEqual([]);
    expect(container.querySelector('[data-testid="plugin-client-diagnostics"]')).toBeNull();

    await act(async () => {
      container.querySelector<HTMLElement>('[data-plugin-detail-host-switch="worktrees"]')?.click();
    });
    expect(clientDiagnostics.read(worktreesEntry)).toEqual([]);

    // 2. Live language switch updates lazy `() => i18next.t(...)` titles on registered project & settings surfaces.
    const triageEntry = owner.findInstallation('workspace', 'feedback-triage')!;
    await act(async () =>
      root.render(
        <SettingsStoryProviders>
          <AuthenticatedConvexContext.Provider value={convexAuth}>
            <Provider store={store}>
              <WorkspaceClientPluginsContext.Provider value={owner}>
                <RoutedSurface
                  workspaceId={workspace}
                  pluginId="worktrees"
                  id="worktrees"
                  kind="project"
                  params={{}}
                  target={{ project: { workspaceId: workspace, machineId: 'm-mac', projectId: 'proj-1' } }}
                />
                <PluginInstallationSettings entry={triageEntry} />
              </WorkspaceClientPluginsContext.Provider>
            </Provider>
          </AuthenticatedConvexContext.Provider>
        </SettingsStoryProviders>
      )
    );
    expect(container.querySelector('header')?.textContent).toContain('Worktrees');
    expect(container.querySelector('h3')?.textContent).toBe('Feedback Triage');

    await act(async () => {
      await i18next.changeLanguage('zh_CN');
    });
    expect(container.querySelector('header')?.textContent).not.toBe('');
    expect(container.querySelector('h3')?.textContent).toBe(
      i18next.t('extensions.feedbackTriage.title')
    );
    expect(container.querySelector('header')?.textContent).toContain(
      i18next.t('extensions.worktrees.title')
    );
  } finally {
    mockedVisibleMachines.machines.delete('m-mac');
    mockedVisibleMachines.machines.delete('m-cloud');
    await i18next.changeLanguage(previousLanguage || 'en');
    setBuiltinClientPluginEnabled(workspace, 'worktrees', false);
    setBuiltinClientPluginEnabled(workspace, 'feedback-triage', false);
    await act(async () => root.unmount());
    container.remove();
    await owner.close();
  }
});

it('closes the InstaBox Delete sandbox confirmation synchronously and reports async rejection via toast without duplicate inline alerts', async () => {
  await import('../src/i18n');
  const { Toast } = await import('@lody/ui');
  const { toast, toastManager } = await import('../src/lib/toast');
  const { builtinClientCatalog, setBuiltinClientPluginEnabled } =
    await import('../src/plugins/builtins/catalog');
  const { WorkspaceClientPlugins } = await import('../src/plugins/client-host-provider');
  const { PluginInstallationSettings } = await import('../src/plugins/shell-surfaces');
  const { WorkspacePluginReads } = await import('../src/plugins/workspace-client');
  const { createWorkspacePluginRegistry } =
    await import('../src/plugins/workspace-plugin-registry');
  const { createTestI18n, withTestI18n } = await import('./test-i18n');

  const workspace = 'ws-instabox-delete-confirmed';
  setBuiltinClientPluginEnabled(workspace, 'instabox', true);
  const owner = new WorkspaceClientPlugins(workspace, 'instabox-delete');
  const reads = new WorkspacePluginReads(workspace);
  const i18n = createTestI18n();
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);

  const destroyDeferred = Promise.withResolvers<never>();
  destroyDeferred.promise.catch(() => {});
  let destroyCalls = 0;

  try {
    const builtins = builtinClientCatalog(workspace, 'm-online', (entry) =>
      createWorkspacePluginRegistry(entry, reads, owner)
    );
    const instaboxManifest = builtins.find((item) => item.pluginId === 'instabox')!.dev.manifest;
    const onlineMachineHalf = {
      workspaceId: workspace,
      sourceKey: 'machine:m-online' as const,
      machineId: 'm-online',
      pluginId: 'instabox',
      digest: '',
      enabled: true,
      inspection: { preferences: { templateId: 'agent-browser' }, configured: ['apiKey'] },
      setSecret: async () => {},
      control: async () => {},
      machinePort: {
        call: async (_method: string, descriptorId: string) => {
          if (descriptorId === 'templates') {
            return {
              configured: true,
              configuredTemplateId: 'agent-browser',
              templates: [{ id: 'agent-browser', creatable: true, default: true }],
            };
          }
          if (descriptorId === 'destroy') {
            destroyCalls += 1;
            return destroyDeferred.promise;
          }
          return {
            configured: true,
            sandbox: {
              sandboxId: 'm_delete_target_01',
              name: 'lody-del01',
              state: 'running' as const,
            },
          };
        },
      },
      dev: {
        workspaceId: workspace,
        machineId: 'm-online',
        owner: true,
        manifest: instaboxManifest,
      },
      registry: () => ({}) as never,
    };
    owner.setOnlineMachines(['m-online']);
    await owner.update([...builtins, onlineMachineHalf as never]);
    reads.publish({
      machines: [
        {
          machine: { workspaceId: workspace, machineId: 'm-online' } as never,
          name: 'DESKTOP-ONLINE',
          presence: 'online',
          agentConfigs: [],
        },
      ],
      plugins: [
        {
          pluginId: 'instabox',
          title: 'InstaBox sandboxes',
          version: '0.1.1',
          enabled: true,
          state: 'running',
          clientDigest: '',
          machine: { workspaceId: workspace, machineId: 'm-online' } as never,
        },
      ],
    });

    const entry = owner
      .installations()
      .find((item) => item.pluginId === 'instabox' && item.sourceKey === 'workspace')!;
    await act(async () =>
      root.render(
        withTestI18n(
          <Toast.Provider manager={toastManager}>
            <PluginInstallationSettings entry={entry} />
          </Toast.Provider>,
          i18n
        )
      )
    );

    const menuTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="lody-del01"]'
    )!;
    expect(menuTrigger).not.toBeNull();
    await act(async () => {
      menuTrigger.click();
    });
    const deleteItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (el) => el.textContent?.trim() === 'Delete'
    )!;
    await act(async () => {
      deleteItem.click();
    });
    expect(document.body.textContent).toContain('Delete sandbox lody-del01?');

    const confirmDeleteBtn = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.trim() === 'Delete sandbox'
    )!;
    expect(confirmDeleteBtn).toBeDefined();

    // Clicking "Delete sandbox" closes the AlertDialog immediately while the RPC is still pending.
    await act(async () => {
      confirmDeleteBtn.click();
    });
    expect(destroyCalls).toBe(1);
    expect(document.body.textContent).not.toContain('Delete sandbox lody-del01?');

    // When the in-flight RPC rejects, it reports via non-modal toast (without Retry or duplicate inline alert).
    await act(async () => {
      destroyDeferred.reject(new Error('Sandbox deletion timed out'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(document.body.textContent).toContain('Sandbox deletion timed out');
    const retryToastButtons = [...document.body.querySelectorAll<HTMLButtonElement>('button')].filter(
      (btn) => btn.textContent?.trim() === 'Retry'
    );
    expect(retryToastButtons).toHaveLength(0);
  } finally {
    destroyDeferred.reject(new Error('cleanup'));
    act(() => toast.dismiss());
    setBuiltinClientPluginEnabled(workspace, 'instabox', false);
    await act(async () => root.unmount());
    container.remove();
    await owner.close();
  }
});

it('renders Pulse recap diagnostics, active delegation fleet, and session trace waterfall through the plugin host', async () => {
  const { buildSessionTrace, buildWorkspacePulse } =
    await import('../src/plugins/builtins/pulse/model');
  const { clearPulseTurnSampleCache } =
    await import('../src/plugins/builtins/pulse/use-pulse-sampler');
  const { builtinClientCatalog, isBuiltinClientPluginEnabled, setBuiltinClientPluginEnabled } =
    await import('../src/plugins/builtins/catalog');
  const { WorkspaceClientPlugins, WorkspaceClientPluginsContext } =
    await import('../src/plugins/client-host-provider');
  const { createWorkspacePluginRegistry } =
    await import('../src/plugins/workspace-plugin-registry');
  const { WorkspacePluginReads } = await import('../src/plugins/workspace-client');
  const { PluginSidebar, RoutedSurface } = await import('../src/plugins/shell-surfaces');
  const { SettingsStoryProviders, RoutedStory } =
    await import('../src/stories/settings-story-shell');
  const { AuthenticatedConvexContext } = await import('../src/hooks/use-authenticated-convex');
  const { Provider, createStore } = await import('jotai');

  clearPulseTurnSampleCache();
  const workspaceId = 'ws-pulse-test';
  const nowMs = Date.parse('2026-12-08T12:00:00.000Z');
  const rootRef = {
    workspaceId,
    machineId: 'm-local',
    sessionId: 's-root',
    projectId: 'p-lody',
  } as import('@lody/plugin-sdk').SessionRef;
  const remoteChildRef = {
    workspaceId,
    machineId: 'm-cloud',
    sessionId: 's-remote',
    projectId: 'p-lody',
  } as import('@lody/plugin-sdk').SessionRef;
  const settledWorktreeRef = {
    workspaceId,
    machineId: 'm-local',
    sessionId: 's-settled-wt',
    projectId: 'p-lody',
  } as import('@lody/plugin-sdk').SessionRef;

  const sessions: readonly import('@lody/plugin-sdk').SessionSummary[] = [
    {
      session: rootRef,
      title: 'Plan search index rebuild',
      status: 'waiting',
      machinePresence: 'online',
      isMine: true,
      userId: 'u-1',
      archived: false,
      createdAt: nowMs - 2 * 3_600_000,
      updatedAt: nowMs - 60_000,
      awaitingUserSince: nowMs - 5 * 60_000,
      agentType: 'codex',
      lastModel: { modelId: 'gpt-6.1-sol', name: 'gpt-6.1-sol' },
      contextWindowUsage: { usedTokens: 184_000, maxTokens: 200_000 },
      pullRequests: [
        { url: 'https://github.com/LodyAI/Lody/pull/42', state: 'merged', draft: false },
      ],
      unpublishedChanges: true,
    },
    {
      session: remoteChildRef,
      title: 'Verify Linux benchmark shard',
      status: 'busy',
      machinePresence: 'online',
      isMine: true,
      userId: 'u-1',
      archived: false,
      createdAt: nowMs - 45 * 60_000,
      updatedAt: nowMs - 10_000,
      openedBySessionId: 's-root',
      openedByRootSessionId: 's-root',
      agentType: 'claude',
      lastModel: { modelId: 'opus-5.5', name: 'opus-5.5' },
      pullRequests: [],
    },
    {
      session: settledWorktreeRef,
      title: 'Old settled refactor',
      status: 'idle',
      machinePresence: 'online',
      isMine: true,
      userId: 'u-1',
      archived: false,
      isWorktree: true,
      branchName: 'lody/old-refactor',
      settledAt: nowMs - 3 * 86_400_000,
      createdAt: nowMs - 4 * 86_400_000,
      updatedAt: nowMs - 3 * 86_400_000,
      agentType: 'codex',
      lastModel: { modelId: 'gpt-6.1-sol', name: 'gpt-6.1-sol' },
      pullRequests: [],
    },
  ];

  const rootTurns: readonly import('@lody/plugin-sdk').SessionTurnRecord[] = [
    {
      turnId: 't-1',
      role: 'assistant',
      createdAt: nowMs - 60 * 60_000,
      endedAt: nowMs - 30 * 60_000,
      permissionWaitMs: 6 * 60_000,
      finished: true,
      stopReason: 'end_turn',
      previewText: 'Rebuilt index',
      proseMarkdown: 'Rebuilt index',
      toolCalls: [
        {
          toolCallId: 'tc-cargo',
          toolName: 'bash',
          acpKind: 'execute',
          title: 'cargo test --workspace',
          command: 'cargo test --workspace',
          status: 'failed',
          locations: [{ path: 'src/index.rs', line: 44 }],
          startedAt: nowMs - 55 * 60_000,
          endedAt: nowMs - 45 * 60_000,
        },
        {
          toolCallId: 'tc-compact',
          toolName: 'compact',
          acpKind: 'other',
          title: 'Compacted thread',
          status: 'completed',
          locations: [],
          activityKind: 'context_compaction',
          startedAt: nowMs - 40 * 60_000,
          endedAt: nowMs - 40 * 60_000,
        },
      ],
      subagentRuns: [
        {
          runId: 'sub-1',
          title: 'Audit schema migrations',
          status: 'completed',
          modelId: 'sonnet-5.5',
          startedAt: nowMs - 44 * 60_000,
          endedAt: nowMs - 38 * 60_000,
        },
      ],
    },
  ];

  const remoteTurns: readonly import('@lody/plugin-sdk').SessionTurnRecord[] = [
    {
      turnId: 't-remote-1',
      role: 'assistant',
      createdAt: nowMs - 45 * 60_000,
      endedAt: nowMs - 35 * 60_000,
      finished: true,
      stopReason: 'end_turn',
      previewText: 'Benchmarks green',
      proseMarkdown: 'Benchmarks green',
      toolCalls: [],
      subagentRuns: [],
    },
  ];

  const trace = buildSessionTrace({
    session: sessions[0],
    turns: rootTurns,
    childSessions: [sessions[1]!],
    nowMs,
  });
  expect(trace.breakdown.toolsMs).toBe(16 * 60_000);
  expect(trace.breakdown.modelMs).toBe(8 * 60_000);
  expect(trace.breakdown.waitingMs).toBe(11 * 60_000);
  expect(trace.counts.compactions).toBe(1);
  expect(trace.steps.some((s) => s.kind === 'delegation' && s.isRemote)).toBe(true);

  const pulse = buildWorkspacePulse({
    sessions,
    sampledTurnsBySessionId: new Map([
      ['s-root', rootTurns],
      ['s-remote', remoteTurns],
    ]),
    machines: [
      {
        machine: { workspaceId, machineId: 'm-local' } as import('@lody/plugin-sdk').MachineRef,
        name: 'MacBook Pro',
        presence: 'online',
        agentConfigs: [],
      },
      {
        machine: { workspaceId, machineId: 'm-cloud' } as import('@lody/plugin-sdk').MachineRef,
        name: 'Linux Build Box',
        presence: 'online',
        agentConfigs: [],
      },
    ],
    projects: [],
    roles: [],
    schedules: [],
    range: '7d',
    nowMs,
  });
  expect(pulse.headline.peakConcurrency.count).toBe(2);
  expect(pulse.handoffs.remoteHandoffs).toBe(1);
  expect(pulse.diagnostics.toolFriction.topFailing[0]?.label).toBe('cargo test --workspace');
  expect(pulse.diagnostics.contextHealth.highPressureSessions[0]?.pct).toBe(92);
  expect(pulse.diagnostics.outcomes.settledUnarchivedWorktrees).toHaveLength(1);

  const owner = new WorkspaceClientPlugins(workspaceId, 'pulse-host');
  const reads = new WorkspacePluginReads(workspaceId);
  reads.publish({
    projects: [],
    agentRoles: { synced: true, items: [] },
    machines: [
      {
        machine: { workspaceId, machineId: 'm-local' } as import('@lody/plugin-sdk').MachineRef,
        name: 'MacBook Pro',
        presence: 'online',
        agentConfigs: [],
      },
    ],
    sessions,
    history: async (s, id) => {
      if (id === 'sessionTurns') {
        return {
          items: s.session.sessionId === 's-root' ? rootTurns : remoteTurns,
        };
      }
      return null;
    },
  });

  expect(isBuiltinClientPluginEnabled(workspaceId, 'pulse')).toBe(false);
  const entries = builtinClientCatalog(workspaceId, 'm-local', (entry) =>
    createWorkspacePluginRegistry(entry, reads, owner)
  );
  await owner.update(entries);

  const store = createStore();
  const convexAuth = {
    authSessionId: 'pulse-test-session',
    isAuthenticated: true,
    isLoading: false,
    isRecovering: false,
    confirmedUnauthenticated: false,
    claimAutomaticCommand: () => false,
    requestAuthRecovery: () => {},
  };
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  // PulseScreen derives its 7d window from the clock; pin it to the fixture.
  vi.useFakeTimers({ toFake: ['Date'], now: nowMs });
  try {
    await act(async () =>
      root.render(
        <SettingsStoryProviders>
          <AuthenticatedConvexContext.Provider value={convexAuth}>
            <Provider store={store}>
              <WorkspaceClientPluginsContext.Provider value={owner}>
                <RoutedStory initialPath="/lody/p/pulse/overview">
                  <RoutedSurface
                    workspaceId={workspaceId}
                    pluginId="pulse"
                    kind="screen"
                    id="overview"
                    params={{ range: '7d' }}
                  />
                </RoutedStory>
                <div data-testid="plugin-sidebar-probe">
                  <PluginSidebar workspaceId={workspaceId}>
                    <span data-testid="plugin-sidebar-body" />
                  </PluginSidebar>
                </div>
              </WorkspaceClientPluginsContext.Provider>
            </Provider>
          </AuthenticatedConvexContext.Provider>
        </SettingsStoryProviders>
      )
    );
    for (let i = 0; i < 6; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }

    expect(container.querySelector('[data-testid="pulse-screen"]')).toBeNull();

    await act(async () => {
      await owner.setClientPluginEnabled('pulse', true);
    });
    expect(container.querySelector('[data-testid="pulse-screen"]')).not.toBeNull();
    while (!container.textContent?.includes('Inspected turn history for 3 of 3 conversations')) {
      await act(async () => {});
    }
    expect(container.textContent).toContain('cargo test --workspace');
    expect(container.textContent).toContain('92%');

    const sidebarProbe = container.querySelector<HTMLElement>(
      '[data-testid="plugin-sidebar-probe"]'
    );
    const pulseSidebarButton = Array.from(sidebarProbe?.querySelectorAll('button') ?? []).find(
      (button) => button.textContent?.trim() === 'Pulse'
    );
    expect(pulseSidebarButton).not.toBeUndefined();
    // The entry belongs to the sidebar header slot, before the native sidebar body.
    expect(
      pulseSidebarButton!.compareDocumentPosition(
        sidebarProbe!.querySelector('[data-testid="plugin-sidebar-body"]')!
      ) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();

    const tabs = Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]'));
    const activeTabBtn = tabs.find((el) => el.textContent?.includes('Active Runs'));
    expect(activeTabBtn).not.toBeUndefined();
    await act(async () => {
      activeTabBtn?.click();
    });
    expect(container.textContent).toContain('Plan search index rebuild');
    expect(container.textContent).toContain('Verify Linux benchmark shard');

    const traceBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === 'Trace'
    );
    expect(traceBtn).not.toBeUndefined();
    await act(async () => {
      traceBtn?.click();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="pulse-trace-inspector"]')).not.toBeNull();
    expect(container.textContent).toContain('Audit schema migrations');

    await act(async () => {
      await owner.setClientPluginEnabled('pulse', false);
    });
    expect(container.querySelector('[data-testid="pulse-screen"]')).toBeNull();
  } finally {
    vi.useRealTimers();
    setBuiltinClientPluginEnabled(workspaceId, 'pulse', false);
    await act(async () => root.unmount());
    container.remove();
    await owner.close();
  }
}, 15_000);

it('resolves >200th active and archived session traces in SessionTraceHeaderAction and deep-linked PulseScreen without falling back to session #1', async () => {
  const { clearPulseTurnSampleCache } =
    await import('../src/plugins/builtins/pulse/use-pulse-sampler');
  const { builtinClientCatalog, setBuiltinClientPluginEnabled } =
    await import('../src/plugins/builtins/catalog');
  const { WorkspaceClientPlugins, WorkspaceClientPluginsContext } =
    await import('../src/plugins/client-host-provider');
  const { createWorkspacePluginRegistry } =
    await import('../src/plugins/workspace-plugin-registry');
  const { WorkspacePluginReads } = await import('../src/plugins/workspace-client');
  const { PluginSessionActions, RoutedSurface } = await import('../src/plugins/shell-surfaces');
  const { SettingsStoryProviders, RoutedStory } =
    await import('../src/stories/settings-story-shell');
  const { AuthenticatedConvexContext } = await import('../src/hooks/use-authenticated-convex');
  const { Provider, createStore } = await import('jotai');

  clearPulseTurnSampleCache();
  const workspaceId = 'ws-pulse-deep-trace';
  const nowMs = Date.parse('2026-12-08T12:00:00.000Z');

  // Seed 210 active sessions (so session #205 falls outside both the 200-session recap window
  // and the 60-item picker slice) plus an archived session and a child subagent run of #205.
  const activeSessions: import('@lody/plugin-sdk').SessionSummary[] = Array.from(
    { length: 210 },
    (_, idx) => {
      const rank = idx + 1;
      const id = `s-${String(rank).padStart(3, '0')}`;
      return {
        session: {
          workspaceId,
          machineId: 'm-local',
          sessionId: id,
          projectId: 'p-lody',
        } as import('@lody/plugin-sdk').SessionRef,
        title: rank === 1 ? 'Newest Session #1' : rank === 205 ? 'Deep Incident #205' : `Session #${rank}`,
        status: 'idle',
        machinePresence: 'online',
        isMine: true,
        userId: 'u-1',
        archived: false,
        createdAt: nowMs - 14 * 86_400_000 - rank * 60_000,
        updatedAt: nowMs - 10 * 86_400_000 - rank * 60_000,
        agentType: 'codex',
        lastModel: { modelId: 'gpt-6.1-sol', name: 'gpt-6.1-sol' },
        pullRequests: [],
      };
    }
  );

  const deepSessionRef = activeSessions[204]!.session; // s-205
  const deepChildRef = {
    workspaceId,
    machineId: 'm-local',
    sessionId: 's-205-child',
    projectId: 'p-lody',
  } as import('@lody/plugin-sdk').SessionRef;
  const archivedRef = {
    workspaceId,
    machineId: 'm-local',
    sessionId: 's-archived-postmortem',
    projectId: 'p-lody',
  } as import('@lody/plugin-sdk').SessionRef;

  const sessions: readonly import('@lody/plugin-sdk').SessionSummary[] = [
    ...activeSessions,
    {
      session: deepChildRef,
      title: 'Verify rollback telemetry',
      status: 'idle',
      machinePresence: 'online',
      isMine: true,
      userId: 'u-1',
      archived: true,
      openedBySessionId: 's-205',
      openedByRootSessionId: 's-205',
      createdAt: nowMs - 14 * 86_400_000 - 205 * 60_000 + 5_000,
      updatedAt: nowMs - 10 * 86_400_000 - 205 * 60_000 + 10_000,
      agentType: 'claude',
      lastModel: { modelId: 'sonnet-5.5', name: 'sonnet-5.5' },
      pullRequests: [],
    },
    {
      session: archivedRef,
      title: 'Archived Postmortem #212',
      status: 'idle',
      machinePresence: 'online',
      isMine: true,
      userId: 'u-1',
      archived: true,
      createdAt: nowMs - 20 * 86_400_000,
      updatedAt: nowMs - 19 * 86_400_000,
      agentType: 'codex',
      lastModel: { modelId: 'gpt-6.1-sol', name: 'gpt-6.1-sol' },
      pullRequests: [],
    },
  ];

  const turnsBySession: Record<string, readonly import('@lody/plugin-sdk').SessionTurnRecord[]> = {
    's-001': [
      {
        turnId: 't-001',
        role: 'assistant',
        createdAt: nowMs - 30_000,
        endedAt: nowMs - 10_000,
        finished: true,
        stopReason: 'end_turn',
        previewText: 'Top session turn',
        proseMarkdown: 'Top session turn',
        toolCalls: [
          {
            toolCallId: 'tc-top',
            toolName: 'bash',
            acpKind: 'execute',
            title: 'echo top-session-1',
            command: 'echo top-session-1',
            status: 'completed',
            locations: [],
            startedAt: nowMs - 25_000,
            endedAt: nowMs - 15_000,
          },
        ],
        subagentRuns: [],
      },
    ],
    's-205': [
      {
        turnId: 't-205',
        role: 'assistant',
        createdAt: nowMs - 10 * 86_400_000 - 205 * 60_000,
        endedAt: nowMs - 10 * 86_400_000 - 205 * 60_000 + 30_000,
        finished: true,
        stopReason: 'end_turn',
        previewText: 'Rolled back API deployment',
        proseMarkdown: 'Rolled back API deployment',
        toolCalls: [
          {
            toolCallId: 'tc-205',
            toolName: 'bash',
            acpKind: 'execute',
            title: 'kubectl rollout undo deployment/api',
            command: 'kubectl rollout undo deployment/api',
            status: 'failed',
            locations: [],
            startedAt: nowMs - 10 * 86_400_000 - 205 * 60_000 + 2_000,
            endedAt: nowMs - 10 * 86_400_000 - 205 * 60_000 + 18_000,
          },
        ],
        subagentRuns: [],
      },
    ],
    's-archived-postmortem': [
      {
        turnId: 't-arch',
        role: 'assistant',
        createdAt: nowMs - 19 * 86_400_000,
        endedAt: nowMs - 19 * 86_400_000 + 20_000,
        finished: true,
        stopReason: 'end_turn',
        previewText: 'Archived trace restored',
        proseMarkdown: 'Archived trace restored',
        toolCalls: [
          {
            toolCallId: 'tc-arch',
            toolName: 'bash',
            acpKind: 'execute',
            title: 'pg_restore postmortem.dump',
            command: 'pg_restore postmortem.dump',
            status: 'failed',
            locations: [],
            startedAt: nowMs - 19 * 86_400_000 + 1_000,
            endedAt: nowMs - 19 * 86_400_000 + 12_000,
          },
        ],
        subagentRuns: [],
      },
    ],
  };

  const owner = new WorkspaceClientPlugins(workspaceId, 'pulse-deep-host');
  const reads = new WorkspacePluginReads(workspaceId);
  reads.publish({
    projects: [],
    agentRoles: { synced: true, items: [] },
    machines: [
      {
        machine: { workspaceId, machineId: 'm-local' } as import('@lody/plugin-sdk').MachineRef,
        name: 'MacBook Pro',
        presence: 'online',
        agentConfigs: [],
      },
    ],
    sessions,
    history: async (s, id) => {
      if (id === 'sessionTurns') {
        return { items: turnsBySession[s.session.sessionId] ?? [] };
      }
      return null;
    },
  });

  setBuiltinClientPluginEnabled(workspaceId, 'pulse', true);
  const entries = builtinClientCatalog(workspaceId, 'm-local', (entry) =>
    createWorkspacePluginRegistry(entry, reads, owner)
  );
  await owner.update(entries);

  const store = createStore();
  const convexAuth = {
    authSessionId: 'pulse-deep-session',
    isAuthenticated: true,
    isLoading: false,
    isRecovering: false,
    confirmedUnauthenticated: false,
    claimAutomaticCommand: () => false,
    requestAuthRecovery: () => {},
  };
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  vi.useFakeTimers({ toFake: ['Date'], now: nowMs });
  try {
    await act(async () =>
      root.render(
        <SettingsStoryProviders>
          <AuthenticatedConvexContext.Provider value={convexAuth}>
            <Provider store={store}>
              <WorkspaceClientPluginsContext.Provider value={owner}>
                <RoutedStory initialPath="/lody/p/pulse/overview">
                  <RoutedSurface
                    workspaceId={workspaceId}
                    pluginId="pulse"
                    kind="screen"
                    id="overview"
                    params={{ tab: 'trace', session: deepSessionRef.sessionId, range: '7d' }}
                  />
                </RoutedStory>
                <div data-testid="header-deep">
                  <PluginSessionActions session={deepSessionRef} />
                </div>
                <div data-testid="header-archived">
                  <PluginSessionActions session={archivedRef} />
                </div>
              </WorkspaceClientPluginsContext.Provider>
            </Provider>
          </AuthenticatedConvexContext.Provider>
        </SettingsStoryProviders>
      )
    );
    for (let i = 0; i < 8; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }

    // 1. Deep-linked PulseScreen (?tab=trace&session=s-205) renders session #205's trace,
    // its child delegation, and prepends #205 into the session picker instead of falling back to #1.
    const screenEl = container.querySelector<HTMLElement>('[data-testid="pulse-screen"]');
    expect(screenEl).not.toBeNull();
    expect(screenEl?.textContent).toContain('Deep Incident #205');
    expect(screenEl?.textContent).toContain('kubectl rollout undo');
    expect(screenEl?.textContent).toContain('Verify rollback telemetry');
    expect(screenEl?.textContent).not.toContain('echo top-session-1');

    // Selecting the command step reveals the full command detail for session #205.
    const commandStepOption = Array.from(
      screenEl?.querySelectorAll<HTMLButtonElement>('[role="option"]') ?? []
    ).find((opt) => opt.textContent?.includes('kubectl rollout undo'));
    expect(commandStepOption).toBeDefined();
    await act(async () => {
      commandStepOption?.click();
    });
    expect(screenEl?.textContent).toContain('kubectl rollout undo deployment/api');

    const pickerTrigger = screenEl?.querySelector<HTMLElement>(
      '[aria-label="Conversation"], button[role="combobox"]'
    );
    expect(pickerTrigger).not.toBeNull();
    expect(pickerTrigger?.textContent).toContain('Deep Incident #205');

    // 2. SessionTraceHeaderAction resolves >150th active sessions (with child delegations) and archived sessions.
    const deepHeaderTrigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="header-deep"] [data-testid="pulse-session-trace-trigger"]'
    );
    expect(deepHeaderTrigger).not.toBeNull();
    await act(async () => {
      deepHeaderTrigger?.click();
    });
    for (let i = 0; i < 6; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
    const drawerContent = document.body.querySelector('[role="dialog"]');
    expect(drawerContent?.textContent).toContain('Deep Incident #205');
    expect(drawerContent?.textContent).toContain('Verify rollback telemetry');

    const headerTrigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="header-archived"] [data-testid="pulse-session-trace-trigger"]'
    );
    expect(headerTrigger).not.toBeNull();
    await act(async () => {
      headerTrigger?.click();
    });
    for (let i = 0; i < 6; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(document.body.textContent).toContain('Archived Postmortem #212');
    expect(document.body.textContent).toContain('pg_restore postmortem.dump');
  } finally {
    vi.useRealTimers();
    setBuiltinClientPluginEnabled(workspaceId, 'pulse', false);
    await act(async () => root.unmount());
    container.remove();
    await owner.close();
  }
}, 15_000);

it('replaces router history when opening or closing a plugin panel on the active session', async () => {
  const {
    createMemoryHistory,
    createRootRoute,
    createRoute,
    createRouter,
    Outlet,
    RouterProvider,
    useRouter,
  } = await import('@tanstack/react-router');
  const { buildPluginPanelCloseNavigation, usePluginNavigation } =
    await import('../src/plugins/routed-navigation');

  let openPlugin: ReturnType<typeof usePluginNavigation> | null = null;
  let closeActivePanel: (() => void) | null = null;

  const rootRoute = createRootRoute({ component: () => <Outlet /> });
  const workspaceRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '$workspaceName',
    component: () => <Outlet />,
  });
  const sessionRoute = createRoute({
    getParentRoute: () => workspaceRoute,
    path: 'sessions/$sessionId',
    component: function SessionProbe() {
      const router = useRouter();
      openPlugin = usePluginNavigation();
      closeActivePanel = () => {
        const panelParams = new URLSearchParams(router.state.location.searchStr);
        panelParams.delete('panel');
        void router.navigate(
          buildPluginPanelCloseNavigation(router.state.location.pathname, panelParams)
        );
      };
      return <div data-testid="session-probe">{router.state.location.href}</div>;
    },
  });
  const routeTree = rootRoute.addChildren([workspaceRoute.addChildren([sessionRoute])]);
  const history = createMemoryHistory({
    initialEntries: ['/acme/sessions/sess-1', '/acme/sessions/sess-2'],
  });
  const router = createRouter({ routeTree, history });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(<RouterProvider router={router} />);
    });
    await act(async () => {
      await router.load();
    });

    expect(history.length).toBe(2);
    expect(router.state.location.href).toBe('/acme/sessions/sess-2');

    // Opening a panel on the SAME session replaces history instead of pushing.
    await act(async () => {
      openPlugin!(
        'demo',
        'inspector',
        'panel',
        { tab: 'logs' },
        {
          machineId: 'm1',
          sessionId: 'sess-2',
        }
      );
      await router.load();
    });
    expect(history.length).toBe(2);
    expect(router.state.location.href).toBe(
      '/acme/sessions/sess-2?tab=logs&panel=demo%3Ainspector'
    );

    // Closing the panel replaces history and preserves non-panel search params.
    await act(async () => {
      closeActivePanel!();
      await router.load();
    });
    expect(history.length).toBe(2);
    expect(router.state.location.href).toBe('/acme/sessions/sess-2?tab=logs');

    // Opening a panel with no extra params and closing removes the `?` cleanly.
    await act(async () => {
      await router.navigate({ href: '/acme/sessions/sess-2', replace: true });
      openPlugin!('demo', 'inspector', 'panel', {}, { machineId: 'm1', sessionId: 'sess-2' });
      await router.load();
    });
    expect(router.state.location.href).toBe('/acme/sessions/sess-2?panel=demo%3Ainspector');
    await act(async () => {
      closeActivePanel!();
      await router.load();
    });
    expect(history.length).toBe(2);
    expect(router.state.location.href).toBe('/acme/sessions/sess-2');

    // Opening a panel on a DIFFERENT session pushes a new history entry as usual.
    await act(async () => {
      openPlugin!('demo', 'inspector', 'panel', {}, { machineId: 'm1', sessionId: 'sess-3' });
      await router.load();
    });
    expect(history.length).toBe(3);
    expect(router.state.location.href).toBe('/acme/sessions/sess-3?panel=demo%3Ainspector');
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it('enforces receipt owner match, concurrent deduplication, existing-turn idempotency, and beforeSend cancellation in bindClientSessionCreate', async () => {
  const { LoroDoc } = await import('loro-crdt');
  const { createLoroSessionData } = await import('@lody/shared/session-data');
  const { getSessionRoomId } = await import('@lody/shared');
  const { bindClientSessionCreate } = await import('../src/plugins/client-session-create');
  const { registerComposerTransform, setPluginConfirmHandlerForTests } =
    await import('../src/plugins/composer-before-send');

  const workspaceId = 'ws-bind-create';
  const machineId = 'm-create';
  const userId = 'user-owner';
  const sessionId = '00000000-0000-4000-8000-000000000099' as import('@lody/shared').SessionId;
  const target = { workspaceId, machineId } as import('@lody/plugin-sdk').MachineRef;

  const sessionData = createLoroSessionData({ sessionId, doc: new LoroDoc() });
  const docState: { humanInputReceipts?: Record<string, { userId: string }> } = {};
  const meta: Record<string, unknown> = {
    id: sessionId,
    machineId,
    userId,
    createdAt: '2027-01-01T00:00:00.000Z',
    isArchived: false,
  };
  let appendGate: Promise<void> | null = null;
  let appendCalls = 0;

  const runtime = {
    workspaceId,
    contentMode: 'plaintext',
    repo: {
      getDocMeta: async (roomId: string) =>
        roomId === getSessionRoomId(sessionId) ? { meta } : undefined,
    },
    sendResources: {
      withSessionStore: async <T,>(
        _id: string,
        fn: (store: {
          sessionData: typeof sessionData;
          getState: () => typeof docState;
          setState: (updater: (draft: typeof docState) => void) => void;
          commit: () => Promise<void>;
        }) => Promise<T> | T
      ) =>
        fn({
          sessionData,
          getState: () => docState,
          setState: (updater) => updater(docState),
          commit: async () => {},
        }),
    },
    writer: {
      appendSessionTurn: async (_id: string, entry: import('@lody/shared').SessionHistory) => {
        appendCalls += 1;
        if (appendGate) await appendGate;
        await sessionData.commands.appendTurn(entry as never);
        return 'direct' as const;
      },
      upsertDocMeta: async (_roomId: string, patch: Record<string, unknown>) => {
        Object.assign(meta, patch);
      },
    },
  } as unknown as import('../src/atoms/runtime').WorkspaceRuntime;

  setPluginConfirmHandlerForTests(() => false);
  try {
    // 1. Receipt owner mismatch is rejected before touching history.
    const mismatchCreate = bindClientSessionCreate(
      runtime,
      userId,
      workspaceId,
      machineId,
      new AbortController().signal,
      async () => ({
        type: 'plugin/session-create',
        sessionId,
        userId: 'foreign-user',
        cliType: 'builtin',
        agentType: 'codex',
        createdAt: '2027-01-01T00:00:00.000Z',
        archived: false,
      })
    );
    await expect(
      mismatchCreate(target, { requestId: 'r-mismatch', prompt: 'Inspect logs' })
    ).rejects.toThrow('Plugin session receipt owner mismatch');
    expect(appendCalls).toBe(0);

    // 2. beforeSend cancellation (user declines rewritten prompt) prevents initial turn write.
    const cancelScope = new AbortController();
    registerComposerTransform(workspaceId, cancelScope.signal, () => 'rewritten prompt');
    const cancelledCreate = bindClientSessionCreate(
      runtime,
      userId,
      workspaceId,
      machineId,
      new AbortController().signal,
      async () => ({
        type: 'plugin/session-create',
        sessionId,
        userId,
        cliType: 'builtin',
        agentType: 'codex',
        createdAt: '2027-01-01T00:00:00.000Z',
        archived: false,
      })
    );
    await expect(
      cancelledCreate(target, { requestId: 'r-cancel', prompt: 'Cancel me' })
    ).rejects.toThrow('Session create cancelled');
    cancelScope.abort();
    expect(appendCalls).toBe(0);

    // 3. Concurrent calls for the same sessionId deduplicate via pendingInitialTurns.
    const holdAppend = Promise.withResolvers<void>();
    appendGate = holdAppend.promise;
    const create = bindClientSessionCreate(
      runtime,
      userId,
      workspaceId,
      machineId,
      new AbortController().signal,
      async () => ({
        type: 'plugin/session-create',
        sessionId,
        userId,
        cliType: 'builtin',
        agentType: 'codex',
        createdAt: '2027-01-01T00:00:00.000Z',
        archived: false,
      })
    );
    const first = create(target, { requestId: 'r-dedup', prompt: 'Run audit' });
    const second = create(target, { requestId: 'r-dedup', prompt: 'Run audit' });
    holdAppend.resolve();
    const [res1, res2] = await Promise.all([first, second]);
    appendGate = null;
    expect(res1).toEqual({ workspaceId, machineId, sessionId });
    expect(res2).toEqual({ workspaceId, machineId, sessionId });
    expect(appendCalls).toBe(1);

    // 4. Subsequent call sees ready `plugin-create:${sessionId}` turn and skips duplicate append.
    const res3 = await create(target, { requestId: 'r-dedup', prompt: 'Run audit' });
    expect(res3).toEqual({ workspaceId, machineId, sessionId });
    expect(appendCalls).toBe(1);
    const storedTurn = await sessionData.history.readTurn(`plugin-create:${sessionId}`);
    expect(storedTurn.state).toBe('ready');
  } finally {
    setPluginConfirmHandlerForTests(null);
    sessionData.dispose();
  }
});

it('executes sessionStop and sessionArchive from client-only extensions without a daemon machine half while keeping sessionCreate two-sided', async () => {
  const { LoroDoc } = await import('loro-crdt');
  const { createLoroSessionData } = await import('@lody/shared/session-data');
  const {
    CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
    getMachineRoomId,
    getSessionRoomId,
    readSessionOperationTargets,
  } = await import('@lody/shared');
  const { lodyCommands } = await import('@lody/plugin-sdk');
  const { defineClientPlugin, useLody } = await import('@lody/plugin-sdk/client');
  const { WorkspaceClientPlugins, WorkspaceClientPluginsContext } =
    await import('../src/plugins/client-host-provider');
  const { createWorkspacePluginRegistry } =
    await import('../src/plugins/workspace-plugin-registry');
  const { WorkspacePluginReads } = await import('../src/plugins/workspace-client');
  const { RoutedSurface } = await import('../src/plugins/shell-surfaces');
  const { SettingsStoryProviders, RoutedStory } =
    await import('../src/stories/settings-story-shell');
  const { AuthenticatedConvexContext } = await import('../src/hooks/use-authenticated-convex');
  const { runtimeAtom } = await import('../src/atoms/runtime');
  const { userAtom } = await import('../src/atoms');
  const { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } =
    await import('../src/atoms/workspace-context');
  const { machineMetaCacheAtom } = await import('../src/atoms/doc-meta');
  const { Provider, createStore } = await import('jotai');

  const workspaceId = 'ws-client-only-commands';
  const machineId = 'm-remote';
  const userId = 'u-owner';
  const runningId = '00000000-0000-4000-8000-000000000101' as import('@lody/shared').SessionId;
  const idleId = '00000000-0000-4000-8000-000000000102' as import('@lody/shared').SessionId;

  const runningData = createLoroSessionData({ sessionId: runningId, doc: new LoroDoc() });
  const idleData = createLoroSessionData({ sessionId: idleId, doc: new LoroDoc() });
  await runningData.commands.appendTurn({
    id: 'turn-running-1',
    role: 'assistant',
    timestamp: '2027-01-01T00:00:00.000Z',
    finished: false,
    items: [],
    fileDiff: [],
  } as never);

  const metas = new Map<string, Record<string, unknown>>([
    [
      getMachineRoomId(machineId as import('@lody/shared').MachineId),
      {
        id: machineId,
        ownerUserId: userId,
        protocolCapabilities: CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
      },
    ],
    [
      getSessionRoomId(runningId),
      {
        id: runningId,
        machineId,
        userId,
        createdAt: '2027-01-01T00:00:00.000Z',
        isArchived: false,
        status: { type: 'running' },
      },
    ],
    [
      getSessionRoomId(idleId),
      {
        id: idleId,
        machineId,
        userId,
        createdAt: '2027-01-01T00:00:00.000Z',
        isArchived: false,
        status: { type: 'idle' },
      },
    ],
  ]);

  const docStates = new Map<string, Record<string, unknown>>([
    [runningId, {}],
    [idleId, {}],
  ]);

  const repo = {
    flush: async () => {},
    getDocMeta: async (roomId: string) =>
      metas.has(roomId) ? { meta: metas.get(roomId) } : undefined,
    listDoc: async ({ prefix = '' }: { prefix?: string } = {}) =>
      [...metas.entries()]
        .filter(([k]) => k.startsWith(prefix))
        .map(([docId, meta]) => ({ docId, meta })),
    upsertDocMeta: async (roomId: string, patch: Record<string, unknown>) => {
      metas.set(roomId, { ...(metas.get(roomId) ?? {}), ...patch });
    },
  } as unknown as import('../src/atoms/runtime').WorkspaceRuntime['repo'];

  const runtime = {
    accountId: userId,
    workspaceId: workspaceId as import('@lody/shared').WorkspaceId,
    workspaceSlug: 'lody',
    contentMode: 'plaintext',
    repo,
    readSessionOperationTargets: (
      id: import('@lody/shared').SessionId,
      op: Parameters<typeof readSessionOperationTargets>[2]
    ) => readSessionOperationTargets(repo, id, op),
    ensureDocStream: async () => {},
    releaseSessionStore: async () => {},
    requestSessionCancelRpc: async () => undefined,
    withSessionStore: async <T,>(
      id: string,
      fn: (store: Record<string, unknown>) => Promise<T> | T
    ) => {
      const state = docStates.get(id) ?? {};
      docStates.set(id, state);
      const sessionData = id === runningId ? runningData : idleData;
      return fn({
        sessionData,
        getState: () => state,
        setState: (updater: (draft: Record<string, unknown>) => void) => updater(state),
        commit: async () => {},
        waitUntilSynced: async () => {},
      });
    },
    sendResources: {
      withSessionStore: async <T,>(
        id: string,
        fn: (store: Record<string, unknown>) => Promise<T> | T
      ) => runtime.withSessionStore(id as never, fn as never),
    },
    writer: {
      modeForMachine: () => 'direct' as const,
      modeForSession: async () => 'direct' as const,
      upsertDocMeta: async (roomId: string, patch: Record<string, unknown>) => {
        metas.set(roomId, { ...(metas.get(roomId) ?? {}), ...patch });
      },
      flockRowPut: async () => {},
      flockRowDelete: async () => {},
      deleteDoc: async (roomId: string) => {
        metas.delete(roomId);
      },
    },
  } as unknown as import('../src/atoms/runtime').WorkspaceRuntime;

  const owner = new WorkspaceClientPlugins(workspaceId, 'client-only-cmd');
  owner.setOnlineMachines([machineId]);
  const reads = new WorkspacePluginReads(workspaceId);

  let capturedLody: ReturnType<typeof useLody> | null = null;
  let capturedNoPermLody: ReturnType<typeof useLody> | null = null;

  const pulseLikePlugin = defineClientPlugin((lody) => {
    lody.screens.add({
      id: 'probe',
      title: 'Probe',
      Component: function Probe() {
        capturedLody = useLody();
        return <div data-testid="client-cmd-probe" />;
      },
    });
  });
  const noPermPlugin = defineClientPlugin((lody) => {
    lody.screens.add({
      id: 'probe',
      title: 'NoPermProbe',
      Component: function NoPermProbe() {
        capturedNoPermLody = useLody();
        return <div data-testid="noperm-cmd-probe" />;
      },
    });
  });

  const pulseLikeEntry: import('../src/plugins/client-host-provider').ClientCatalogInstallation = {
    workspaceId,
    machineId: 'm-local',
    sourceKey: 'workspace',
    pluginId: 'pulse-probe',
    digest: 'builtin:pulse-probe:1',
    enabled: true,
    dev: {
      workspaceId,
      machineId: 'm-local',
      owner: false,
      manifest: {
        id: 'pulse-probe',
        title: 'Pulse Probe',
        version: '0.1.0',
        permissions: ['sessions.write'],
      },
    },
    definition: pulseLikePlugin,
    registry: (...args) => createWorkspacePluginRegistry(pulseLikeEntry, reads, owner)(...args),
  };

  const noPermEntry: import('../src/plugins/client-host-provider').ClientCatalogInstallation = {
    workspaceId,
    machineId: 'm-local',
    sourceKey: 'workspace',
    pluginId: 'noperm-probe',
    digest: 'builtin:noperm-probe:1',
    enabled: true,
    dev: {
      workspaceId,
      machineId: 'm-local',
      owner: false,
      manifest: {
        id: 'noperm-probe',
        title: 'NoPerm Probe',
        version: '0.1.0',
      },
    },
    definition: noPermPlugin,
    registry: (...args) => createWorkspacePluginRegistry(noPermEntry, reads, owner)(...args),
  };

  await owner.update([pulseLikeEntry, noPermEntry]);

  const store = createStore();
  store.set(userAtom, { id: userId, email: 'owner@lody.ai', name: 'Owner' } as never);
  store.set(currentWorkspaceIdAtom, workspaceId as never);
  store.set(currentWorkspaceSlugAtom, 'lody');
  store.set(runtimeAtom, runtime);
  store.set(machineMetaCacheAtom, {
    [getMachineRoomId(machineId as import('@lody/shared').MachineId)]: metas.get(
      getMachineRoomId(machineId as import('@lody/shared').MachineId)
    ) as never,
  });

  const convexAuth = {
    authSessionId: 'client-cmd-auth',
    isAuthenticated: true,
    isLoading: false,
    isRecovering: false,
    confirmedUnauthenticated: false,
    claimAutomaticCommand: () => false,
    requestAuthRecovery: () => {},
  };
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <SettingsStoryProviders>
          <AuthenticatedConvexContext.Provider value={convexAuth}>
            <Provider store={store}>
              <WorkspaceClientPluginsContext.Provider value={owner}>
                <RoutedStory initialPath="/lody/p/pulse-probe/probe">
                  <RoutedSurface
                    workspaceId={workspaceId}
                    pluginId="pulse-probe"
                    kind="screen"
                    id="probe"
                    params={{}}
                  />
                  <RoutedSurface
                    workspaceId={workspaceId}
                    pluginId="noperm-probe"
                    kind="screen"
                    id="probe"
                    params={{}}
                  />
                </RoutedStory>
              </WorkspaceClientPluginsContext.Provider>
            </Provider>
          </AuthenticatedConvexContext.Provider>
        </SettingsStoryProviders>
      );
    });

    expect(capturedLody).not.toBeNull();
    expect(capturedNoPermLody).not.toBeNull();
    expect(() => owner.resolveMachine('pulse-probe', machineId)).toThrow(
      /Extension unavailable on machine/
    );

    const runningRef = {
      workspaceId,
      machineId,
      sessionId: runningId,
    } as import('@lody/plugin-sdk').SessionRef;
    const idleRef = {
      workspaceId,
      machineId,
      sessionId: idleId,
    } as import('@lody/plugin-sdk').SessionRef;

    // Undeclared client permission is rejected even without a daemon machine half.
    await expect(
      capturedNoPermLody!.execute(idleRef, lodyCommands.sessionArchive)
    ).rejects.toMatchObject({ code: 'forbidden' });

    // Client-only extension with sessions.write stops and archives sessions across machines.
    await act(async () => {
      await capturedLody!.sessions.requestStop(runningRef);
      await capturedLody!.sessions.requestArchive(idleRef);
    });
    expect(metas.get(getSessionRoomId(idleId))?.isArchived).toBe(true);
    expect(
      (docStates.get(runningId)?.cancelRequest as { turnId?: string } | undefined)?.turnId
    ).toBe('turn-running-1');
    expect(metas.get(getSessionRoomId(runningId))?.lastCanceledTurn).toEqual(expect.any(String));

    // sessionCreate still strictly requires a daemon machine half declaring sessions.write.
    await expect(
      capturedLody!.sessions.create(
        { workspaceId, machineId } as import('@lody/plugin-sdk').MachineRef,
        { requestId: 'req-no-daemon', prompt: 'Hello' }
      )
    ).rejects.toMatchObject({ code: 'not_found' });
  } finally {
    runningData.dispose();
    idleData.dispose();
    await act(async () => root.unmount());
    container.remove();
    await owner.close();
  }
});

it('renders notInstalled instead of wedging on resolving in PluginRoute when a screen slot does not exist after reconciliation', async () => {
  const { PluginRoute } = await import('../src/plugins/plugin-route');
  const { WorkspaceClientPlugins, WorkspaceClientPluginsContext } =
    await import('../src/plugins/client-host-provider');
  const { defineClientPlugin } = await import('@lody/plugin-sdk/client');
  const { createWorkspacePluginRegistry } =
    await import('../src/plugins/workspace-plugin-registry');
  const { WorkspacePluginReads } = await import('../src/plugins/workspace-client');
  const { developerModeEnabledAtom, internalExtensionsBetaEnabledAtom } =
    await import('../src/atoms/settings');
  const { RoutedStory } = await import('../src/stories/settings-story-shell');
  const { createTestI18n, withTestI18n } = await import('./test-i18n');
  const { Provider, createStore } = await import('jotai');

  const workspaceId = 'ws-plugin-route-settled';
  const owner = new WorkspaceClientPlugins(workspaceId, 'route-settled');
  const reads = new WorkspacePluginReads(workspaceId);
  const store = createStore();
  store.set(developerModeEnabledAtom, true);
  store.set(internalExtensionsBetaEnabledAtom, true);
  const i18n = createTestI18n();

  const entry: import('../src/plugins/client-host-provider').ClientCatalogInstallation = {
    workspaceId,
    machineId: 'm-1',
    sourceKey: 'workspace',
    pluginId: 'demo-app',
    digest: 'v1',
    enabled: true,
    dev: {
      workspaceId,
      machineId: 'm-1',
      owner: true,
      manifest: { id: 'demo-app', title: 'Demo App', version: '1.0.0' },
    },
    definition: defineClientPlugin((lody) => {
      lody.screens.add({
        id: 'overview',
        title: 'Overview',
        Component: () => <div data-testid="demo-overview">Overview Ready</div>,
      });
    }),
    registry: (...args) => createWorkspacePluginRegistry(entry, reads, owner)(...args),
  };

  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);

  try {
    // Before initial reconciliation (`revision === 0`), PluginRoute renders `plugins.route.resolving`.
    await act(async () => {
      root.render(
        withTestI18n(
          <Provider store={store}>
            <WorkspaceClientPluginsContext.Provider value={owner}>
              <RoutedStory initialPath="/acme/p/demo-app/missing">
                <PluginRoute
                  workspaceName="acme"
                  pluginId="demo-app"
                  kind="screen"
                  id="missing"
                  params={{}}
                />
              </RoutedStory>
            </WorkspaceClientPluginsContext.Provider>
          </Provider>,
          i18n
        )
      );
    });
    expect(owner.snapshot()).toBe(0);
    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      i18n.t('plugins.route.resolving')
    );

    // Once reconciliation settles (`revision > 0`), an unknown screen id renders `notInstalled` + Plugins link.
    await act(async () => {
      await owner.update([entry]);
    });
    expect(owner.snapshot()).toBeGreaterThan(0);
    const statusText = container.querySelector('[role="status"]')?.textContent ?? '';
    expect(statusText).toContain(i18n.t('plugins.route.notInstalled'));
    expect(statusText).not.toContain(i18n.t('plugins.route.resolving'));
    expect(container.querySelector('a[href="/acme/settings/plugins"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    await owner.close();
  }
});

it('scopes InstaBox auto-wake state per manager machine and never wakes a suspended sandbox for unrelated local drafts', async () => {
  const { WorkspaceClientPlugins } = await import('../src/plugins/client-host-provider');
  const { builtinClientCatalog, setBuiltinClientPluginEnabled } =
    await import('../src/plugins/builtins/catalog');
  const { createWorkspacePluginRegistry } =
    await import('../src/plugins/workspace-plugin-registry');
  const { WorkspacePluginReads } = await import('../src/plugins/workspace-client');
  const { PluginSidebar } = await import('../src/plugins/shell-surfaces');
  const { clientPluginEvents } = await import('../src/plugins/client-events');
  const { createTestI18n, withTestI18n } = await import('./test-i18n');

  const workspace = 'ws-instabox-multimachine-wake';
  setBuiltinClientPluginEnabled(workspace, 'instabox', true);
  const owner = new WorkspaceClientPlugins(workspace, 'instabox-wake');
  const reads = new WorkspacePluginReads(workspace);
  const i18n = createTestI18n();
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const wakeCalls: string[] = [];

  vi.useFakeTimers();
  try {
    const builtins = builtinClientCatalog(workspace, 'm-manager-a', (entry) =>
      createWorkspacePluginRegistry(entry, reads, owner)
    );
    const instaboxManifest = builtins.find((item) => item.pluginId === 'instabox')!.dev.manifest;

    const managerAHalf = {
      workspaceId: workspace,
      sourceKey: 'machine:m-manager-a' as const,
      machineId: 'm-manager-a',
      pluginId: 'instabox',
      digest: '',
      enabled: true,
      inspection: { preferences: {}, configured: ['apiKey'] },
      machinePort: {
        call: async (_method: string, descriptorId: string) => {
          if (descriptorId === 'ensureAwake') {
            wakeCalls.push('m-manager-a');
            return {
              configured: true,
              sandbox: { sandboxId: 'sbx_a', name: 'alpha', state: 'resuming' },
            };
          }
          return {
            configured: true,
            sandbox: { sandboxId: 'sbx_a', name: 'alpha', state: 'suspended' },
          };
        },
      },
      dev: {
        workspaceId: workspace,
        machineId: 'm-manager-a',
        owner: true,
        manifest: instaboxManifest,
      },
      registry: () => ({}) as never,
    };

    const managerBHalf = {
      ...managerAHalf,
      sourceKey: 'machine:m-manager-b' as const,
      machineId: 'm-manager-b',
      machinePort: {
        call: async (_method: string, descriptorId: string) => {
          if (descriptorId === 'ensureAwake') {
            wakeCalls.push('m-manager-b');
          }
          return { configured: true, sandbox: null };
        },
      },
      dev: {
        ...managerAHalf.dev,
        machineId: 'm-manager-b',
      },
    };

    owner.setOnlineMachines(['m-manager-a', 'm-manager-b', 'local-mac']);
    await owner.update([...builtins, managerAHalf as never, managerBHalf as never]);
    reads.publish({
      machines: [
        {
          machine: { workspaceId: workspace, machineId: 'm-manager-a' } as never,
          name: 'Host A',
          presence: 'online',
          agentConfigs: [],
        },
        {
          machine: { workspaceId: workspace, machineId: 'm-manager-b' } as never,
          name: 'Host B',
          presence: 'online',
          agentConfigs: [],
        },
        {
          machine: { workspaceId: workspace, machineId: 'box-1' } as never,
          name: 'instabox-alpha',
          presence: 'offline',
          agentConfigs: [],
        },
        {
          machine: { workspaceId: workspace, machineId: 'local-mac' } as never,
          name: 'MacBook Local',
          presence: 'online',
          agentConfigs: [],
        },
      ],
      plugins: [
        {
          pluginId: 'instabox',
          title: 'InstaBox sandboxes',
          version: '0.1.2',
          enabled: true,
          state: 'running',
          clientDigest: '',
          machine: { workspaceId: workspace, machineId: 'm-manager-a' } as never,
        },
        {
          pluginId: 'instabox',
          title: 'InstaBox sandboxes',
          version: '0.1.2',
          enabled: true,
          state: 'running',
          clientDigest: '',
          machine: { workspaceId: workspace, machineId: 'm-manager-b' } as never,
        },
      ],
    });

    await act(async () => {
      root.render(
        withTestI18n(
          <PluginSidebar workspaceId={workspace}>
            <div />
          </PluginSidebar>,
          i18n
        )
      );
    });
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(container.textContent).toContain('Suspended');

    // Typing a draft (and even submitting) on an unrelated local machine must NOT wake Machine A's sandbox,
    // even though Machine B also enabled InstaBox with no sandbox (`sandbox === null`).
    await act(async () => {
      clientPluginEvents.publish('ui.composer.draft', {
        workspace: { workspaceId: workspace } as never,
        session: {
          workspaceId: workspace,
          machineId: 'local-mac',
          sessionId: 'sess-local',
        } as never,
        hasText: true,
      });
      await vi.advanceTimersByTimeAsync(2_600);
    });
    expect(wakeCalls).toEqual([]);

    await act(async () => {
      clientPluginEvents.publish('ui.message.submitted', {
        workspace: { workspaceId: workspace } as never,
        session: {
          workspaceId: workspace,
          machineId: 'local-mac',
          sessionId: 'sess-local',
        } as never,
      });
      await Promise.resolve();
    });
    expect(wakeCalls).toEqual([]);

    // Typing a draft on `'box-1'` (Machine A's paired sandbox) DOES wake Machine A's sandbox.
    await act(async () => {
      clientPluginEvents.publish('ui.composer.draft', {
        workspace: { workspaceId: workspace } as never,
        session: {
          workspaceId: workspace,
          machineId: 'box-1',
          sessionId: 'sess-sandbox',
        } as never,
        hasText: true,
      });
      await vi.advanceTimersByTimeAsync(2_600);
    });
    expect(wakeCalls).toEqual(['m-manager-a']);
  } finally {
    vi.useRealTimers();
    setBuiltinClientPluginEnabled(workspace, 'instabox', false);
    await act(async () => root.unmount());
    container.remove();
    await owner.close();
  }
});

it('preserves child-tab ?tab=<childId> in panel navigation, opens desktop plugin settings without clobbering the active screen, and renders workspace-builtin own tools across machines', async () => {
  const { z } = await import('zod');
  const { defineTool } = await import('@lody/plugin-sdk');
  const { getSessionRoomId } = await import('@lody/shared');
  const { sessionMetaCacheAtom } = await import('../src/atoms/doc-meta');
  const { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } =
    await import('../src/atoms/workspace-context');
  const { settingsActiveTabAtom, settingsDialogOpenAtom, settingsPluginTargetAtom } =
    await import('../src/atoms/settings');
  const { ForceDesktopLayoutProvider } = await import('../src/hooks/use-mobile');
  const { SettingsStoryProviders } = await import('../src/stories/settings-story-shell');
  const { AuthenticatedConvexContext } = await import('../src/hooks/use-authenticated-convex');
  const { usePluginNavigation } = await import('../src/plugins/routed-navigation');
  const { useWorkspaceNavigation } = await import('../src/plugins/workspace-navigation');
  const {
    createMemoryHistory,
    createRootRoute,
    createRoute,
    createRouter,
    Outlet,
    RouterProvider,
  } = await import('@tanstack/react-router');
  const { Provider, createStore } = await import('jotai');

  // 1. Workspace built-in `tools.render` (`kind === 'own'`, `sourceKey === 'workspace'`) matches sessions on ANY machine in the workspace.
  const scope = new AbortController();
  const toolDef = defineTool('upsert_card', {
    title: 'Upsert triage card',
    description: 'Upsert triage card',
    input: z.object({ title: z.string() }),
    output: z.object({ ok: z.boolean() }),
  });
  const { tools } = createTranscriptSurfaces(
    {
      workspaceId: 'ws-nav',
      sourceKey: 'workspace',
      dev: { machineId: 'm-origin' },
      pluginId: 'feedback-triage',
      digest: 'v1',
    } as Parameters<typeof createTranscriptSurfaces>[0],
    scope.signal,
    { useLody: () => ({ drafts: {} }) } as Parameters<typeof createTranscriptSurfaces>[2]
  );
  tools.render(toolDef, ({ input }) => <div data-testid="triage-tool">{input.title}</div>);

  const toolContainer = document.createElement('div');
  const toolRoot = createRoot(toolContainer);

  // 2. Child-tab panel navigation + desktop `openSettings` overlay state without route clobbering.
  const store = createStore();
  store.set(currentWorkspaceIdAtom, 'ws-nav' as never);
  store.set(currentWorkspaceSlugAtom, 'acme');
  store.set(sessionMetaCacheAtom, {
    [getSessionRoomId('sess-root' as never)]: {
      id: 'sess-root',
      machineId: 'm-other',
      createdAt: '2027-01-01T00:00:00.000Z',
    } as never,
    [getSessionRoomId('sess-child-tab' as never)]: {
      id: 'sess-child-tab',
      parentSessionId: 'sess-root',
      machineId: 'm-other',
      createdAt: '2027-01-01T00:01:00.000Z',
    } as never,
  });

  let routePlugin: ReturnType<typeof usePluginNavigation> | null = null;
  let workspaceNav: ReturnType<typeof useWorkspaceNavigation> | null = null;

  const rootRoute = createRootRoute({ component: () => <Outlet /> });
  const workspaceRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '$workspaceName',
    component: () => <Outlet />,
  });
  const deckRoute = createRoute({
    getParentRoute: () => workspaceRoute,
    path: 'p/$pluginId/$screenId',
    component: function DeckProbe() {
      routePlugin = usePluginNavigation();
      workspaceNav = useWorkspaceNavigation('ws-nav', 'm-origin', scope.signal, 'workspace');
      return <div data-testid="deck-probe" />;
    },
  });
  const sessionRoute = createRoute({
    getParentRoute: () => workspaceRoute,
    path: 'sessions/$sessionId',
    component: () => <div data-testid="session-route" />,
  });
  const routeTree = rootRoute.addChildren([workspaceRoute.addChildren([deckRoute, sessionRoute])]);
  const history = createMemoryHistory({
    initialEntries: ['/acme/p/feedback-triage/deck'],
  });
  const router = createRouter({ routeTree, history });
  const navContainer = document.body.appendChild(document.createElement('div'));
  const navRoot = createRoot(navContainer);

  try {
    act(() =>
      toolRoot.render(
        <TranscriptTool
          target={{
            session: {
              workspaceId: 'ws-nav',
              machineId: 'm-remote-box',
              sessionId: 'sess-remote',
            } as never,
          }}
          call={{
            toolCallId: 'tc-1',
            toolName: 'plugin__feedback-triage__upsert_card',
            acpKind: 'other',
            title: 'Upsert card',
            status: 'completed',
            rawInput: { title: 'Crash on cold open' },
            rawOutput: { ok: true },
            locations: [],
          }}
          raw={<pre>raw fallback</pre>}
        />
      )
    );
    expect(toolContainer.querySelector('[data-testid="triage-tool"]')?.textContent).toBe(
      'Crash on cold open'
    );

    await act(async () => {
      navRoot.render(
        <SettingsStoryProviders>
          <AuthenticatedConvexContext.Provider
            value={{
              authSessionId: 'nav-auth',
              isAuthenticated: true,
              isLoading: false,
              isRecovering: false,
              confirmedUnauthenticated: false,
              claimAutomaticCommand: () => false,
              requestAuthRecovery: () => {},
            }}
          >
            <ForceDesktopLayoutProvider>
              <Provider store={store}>
                <RouterProvider router={router} />
              </Provider>
            </ForceDesktopLayoutProvider>
          </AuthenticatedConvexContext.Provider>
        </SettingsStoryProviders>
      );
      await router.load();
    });

    // Desktop openSettings opens the modal on Plugins -> feedback-triage WITHOUT leaving /p/feedback-triage/deck.
    act(() => {
      workspaceNav!.openSettings('feedback-triage', 'preferences');
    });
    expect(router.state.location.pathname).toBe('/acme/p/feedback-triage/deck');
    expect(store.get(settingsDialogOpenAtom)).toBe(true);
    expect(store.get(settingsActiveTabAtom)).toBe('plugins');
    expect(store.get(settingsPluginTargetAtom)).toEqual({
      pluginId: 'feedback-triage',
      page: 'preferences',
    });

    // Opening a session panel on a child tab navigates to `/sessions/<parentId>?tab=<childId>&panel=...`.
    await act(async () => {
      routePlugin!(
        'pulse',
        'trace',
        'panel',
        {},
        { machineId: 'm-other', sessionId: 'sess-child-tab' }
      );
      await router.load();
    });
    expect(router.state.location.pathname).toBe('/acme/sessions/sess-root');
    const search = new URLSearchParams(router.state.location.searchStr);
    expect(search.get('tab')).toBe('sess-child-tab');
    expect(search.get('panel')).toBe('pulse:trace');
  } finally {
    scope.abort();
    await act(async () => {
      toolRoot.unmount();
      navRoot.unmount();
    });
    navContainer.remove();
  }
});

it('syncs machine readback/clearing, reactive project usePluginConfig, and instant workspace PluginConfigForm controls', async () => {
  await import('../src/i18n');
  const { projectConfigPrefix } = await import('@lody/shared');
  const { defineClientPlugin, PluginConfigForm, usePluginConfig } =
    await import('@lody/plugin-sdk/client');
  const {
    builtinClientCatalog,
    resetBuiltinClientPluginConfigCache,
    setBuiltinClientPluginEnabled,
  } = await import('../src/plugins/builtins/catalog');
  const { WorkspaceClientPlugins, WorkspaceClientPluginsContext } =
    await import('../src/plugins/client-host-provider');
  const { PluginSecretEditorProvider } = await import('../src/plugins/settings-fields');
  const { RoutedSurface, PluginInstallationSettings } =
    await import('../src/plugins/shell-surfaces');
  const { createWorkspacePluginRegistry } =
    await import('../src/plugins/workspace-plugin-registry');
  const { WorkspacePluginReads } = await import('../src/plugins/workspace-client');
  const { SettingsStoryProviders, RoutedStory } =
    await import('../src/stories/settings-story-shell');

  const workspaceId = 'ws-unified-config-dom';
  const otherWorkspaceId = 'ws-unified-config-dom-other';
  resetBuiltinClientPluginConfigCache();
  setBuiltinClientPluginEnabled(workspaceId, 'pulse', true);
  setBuiltinClientPluginEnabled(otherWorkspaceId, 'pulse', true);

  const owner = new WorkspaceClientPlugins(workspaceId, 'unified-dom');
  const otherOwner = new WorkspaceClientPlugins(otherWorkspaceId, 'unified-dom-other');
  const reads = new WorkspacePluginReads(workspaceId);
  const otherReads = new WorkspacePluginReads(otherWorkspaceId);
  owner.setOnlineMachines(['m-1']);

  const controlCalls: Array<{
    action: string;
    changes?: Record<string, string | number | boolean | null>;
  }> = [];
  const secretCalls: Array<{ fieldKey: string; value: string }> = [];
  const projectWrites: Array<Record<string, string | number | boolean | null>> = [];
  owner.projectWriter = async (_entry, _machine, _project, changes) => {
    projectWrites.push(changes);
  };

  let clearProjectBranchPrefix: (() => Promise<void>) | null = null;
  const manifest = {
    id: 'cfg-suite',
    title: 'Config Suite',
    version: '1.0.0',
    config: {
      optionalToken: { type: 'secret' as const, label: 'Optional token' },
      templateId: {
        type: 'string' as const,
        scope: 'machine' as const,
        label: 'Template',
        default: 'agent-browser',
      },
      bootstrapCommand: {
        type: 'string' as const,
        scope: 'machine' as const,
        label: 'Bootstrap command',
      },
      branchPrefix: {
        type: 'string' as const,
        scope: 'project' as const,
        label: 'Branch prefix',
        default: 'feat/',
      },
    },
  };

  let currentMachinePrefs: Record<string, string | number | boolean> = {
    templateId: 'saved-template',
    bootstrapCommand: 'echo custom-boot',
  };
  let currentConfigured = ['optionalToken', 'templateId', 'bootstrapCommand'];

  const workspaceHalf: import('../src/plugins/client-host-provider').ClientCatalogInstallation = {
    workspaceId,
    machineId: 'm-1',
    sourceKey: 'workspace',
    pluginId: 'cfg-suite',
    digest: 'v1',
    enabled: true,
    dev: { workspaceId, machineId: 'm-1', owner: false, manifest },
    definition: defineClientPlugin((lody) => {
      lody.screens.add({
        id: 'probe',
        title: 'Probe',
        Component: function ConfigProbe() {
          const projectRef = {
            workspaceId,
            machineId: 'm-1',
            projectId: 'proj-1',
          } as import('@lody/plugin-sdk').ProjectRef;
          const machineRef = {
            workspaceId,
            machineId: 'm-1',
          } as import('@lody/plugin-sdk').MachineRef;
          const projectCfg = usePluginConfig<{ branchPrefix: string | null }>(projectRef);
          clearProjectBranchPrefix = () => projectCfg.set('branchPrefix', null);
          return (
            <div>
              <output data-testid="project-branch">{String(projectCfg.values.branchPrefix)}</output>
              <PluginConfigForm scope="machine" target={machineRef} />
            </div>
          );
        },
      });
    }),
    registry: (...args) => createWorkspacePluginRegistry(workspaceHalf, reads, owner)(...args),
  };

  const machineHalf: import('../src/plugins/client-host-provider').ClientCatalogInstallation = {
    workspaceId,
    machineId: 'm-1',
    sourceKey: 'machine:m-1',
    pluginId: 'cfg-suite',
    digest: '',
    enabled: true,
    dev: { workspaceId, machineId: 'm-1', owner: true, manifest },
    inspection: {
      lifecycle: 'Running',
      registrations: [],
      diagnostics: [],
      logs: [],
      preferences: { ...currentMachinePrefs },
      configured: [...currentConfigured],
    },
    setSecret: async (fieldKey, value) => {
      secretCalls.push({ fieldKey, value });
      currentConfigured =
        value === ''
          ? currentConfigured.filter((k) => k !== fieldKey)
          : [...new Set([...currentConfigured, fieldKey])];
      return {
        lifecycle: 'Running',
        registrations: [],
        diagnostics: [],
        logs: [],
        preferences: { ...currentMachinePrefs },
        configured: [...currentConfigured],
      };
    },
    control: async (action, changes) => {
      controlCalls.push({ action, changes });
      for (const [k, v] of Object.entries(changes ?? {})) {
        if (v === null) delete currentMachinePrefs[k];
        else currentMachinePrefs[k] = v;
      }
      return {
        lifecycle: 'Running',
        registrations: [],
        diagnostics: [],
        logs: [],
        preferences: { ...currentMachinePrefs },
        configured: [...currentConfigured],
      };
    },
    registry: (...args) => createWorkspacePluginRegistry(machineHalf, reads, owner)(...args),
  };

  const builtins = builtinClientCatalog(workspaceId, 'm-1', (entry) =>
    createWorkspacePluginRegistry(entry, reads, owner)
  );
  const otherBuiltins = builtinClientCatalog(otherWorkspaceId, 'm-1', (entry) =>
    createWorkspacePluginRegistry(entry, otherReads, otherOwner)
  );
  await owner.update([...builtins, workspaceHalf, machineHalf]);
  await otherOwner.update(otherBuiltins);

  const pulseEntry = owner.installations().find((e) => e.pluginId === 'pulse')!;
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <SettingsStoryProviders>
          <WorkspaceClientPluginsContext.Provider value={owner}>
            <PluginSecretEditorProvider>
              <RoutedStory initialPath="/acme/p/cfg-suite/probe">
                <RoutedSurface
                  workspaceId={workspaceId}
                  pluginId="cfg-suite"
                  kind="screen"
                  id="probe"
                  params={{}}
                />
                <div data-testid="pulse-workspace-settings">
                  <PluginInstallationSettings entry={pulseEntry} />
                </div>
              </RoutedStory>
            </PluginSecretEditorProvider>
          </WorkspaceClientPluginsContext.Provider>
        </SettingsStoryProviders>
      );
    });

    // 1. Unconfigured project returns manifest default ('feat/') without throwing, and updates reactively on setProjectRows.
    expect(container.querySelector('[data-testid="project-branch"]')?.textContent).toBe('feat/');
    await act(async () => {
      await owner.setProjectRows([
        {
          key: [...projectConfigPrefix('m-1', 'cfg-suite'), 'proj-1'],
          value: { branchPrefix: 'hotfix/', obsoleteField: true },
        } as never,
      ]);
    });
    expect(container.querySelector('[data-testid="project-branch"]')?.textContent).toBe('hotfix/');

    await act(async () => {
      await clearProjectBranchPrefix!();
    });
    expect(projectWrites).toEqual([{ branchPrefix: null }]);

    // 2. Machine PluginConfigForm reads saved machine values, clears optional bootstrapCommand to null, and updates immediately.
    const inputs = [...container.querySelectorAll<HTMLInputElement>('input[type="text"]')];
    expect(inputs.map((el) => el.value)).toEqual(['saved-template', 'echo custom-boot']);

    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setValue.call(inputs[0], 'next-template');
      inputs[0]!.dispatchEvent(new Event('input', { bubbles: true }));
      setValue.call(inputs[1], '');
      inputs[1]!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const form = container.querySelector('form')!;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(controlCalls).toEqual([
      {
        action: 'configure',
        changes: { templateId: 'next-template', bootstrapCommand: null },
      },
    ]);
    const refreshedInputs = [...container.querySelectorAll<HTMLInputElement>('input[type="text"]')];
    expect(refreshedInputs.map((el) => el.value)).toEqual(['next-template', '']);

    // Optional secret can be cleared via the Clear button in SecretEditorDialog.
    const secretTrigger = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Optional token')
    );
    expect(secretTrigger?.textContent).toContain('Saved');
    await act(async () => {
      secretTrigger?.click();
    });
    const clearSecretBtn = [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.trim() === 'Clear'
    );
    expect(clearSecretBtn).toBeDefined();
    await act(async () => {
      clearSecretBtn?.click();
    });
    expect(secretCalls).toEqual([{ fieldKey: 'optionalToken', value: '' }]);
    expect(secretTrigger?.textContent).not.toContain('Saved');

    // 3. Workspace PluginConfigForm for Pulse applies discrete Switch immediately (no Save button) and stays workspace-isolated.
    const pulsePanel = container.querySelector('[data-testid="pulse-workspace-settings"]')!;
    expect(pulsePanel.querySelector('form')).toBeNull();
    const switches = [...pulsePanel.querySelectorAll<HTMLElement>('[role="switch"]')];
    expect(switches.length).toBe(2);
    expect(switches[0]?.getAttribute('aria-checked')).toBe('true');
    await act(async () => {
      switches[0]?.click();
    });
    expect(switches[0]?.getAttribute('aria-checked')).toBe('false');
    expect(
      owner.installations().find((e) => e.pluginId === 'pulse')?.clientPreferences
    ).toMatchObject({ showSidebarEntry: false });
    expect(
      otherOwner.installations().find((e) => e.pluginId === 'pulse')?.clientPreferences
    ).toEqual({});
  } finally {
    setBuiltinClientPluginEnabled(workspaceId, 'pulse', false);
    setBuiltinClientPluginEnabled(otherWorkspaceId, 'pulse', false);
    resetBuiltinClientPluginConfigCache();
    await act(async () => root.unmount());
    container.remove();
    await owner.close();
    await otherOwner.close();
  }
});

it('isolates per-kind shell and transcript channels so sidebar row updates and unrelated slots do not wake consumers', async () => {
  const { useContext } = await import('react');
  const { FileIconContext } = await import('../src/components/icons/file-icons/context');
  const {
    PluginComposerActions,
    PluginFileIcons,
    publishPluginSidebarRows,
    RoutedSurface,
    scopedSlots,
  } = await import('../src/plugins/shell-surfaces');

  const workspaceId = 'ws-channel-selectivity';
  const scope = new AbortController();
  const source = surfaceSourceKey({
    pluginId: 'channel-probe',
    sourceKey: 'workspace',
    digest: 'v1',
  });
  const addShell = scopedSlots(
    workspaceId,
    source,
    {} as never,
    scope.signal,
    undefined,
    undefined,
    'channel-probe',
    '1.0.0'
  );
  addShell('screen', 'dashboard', () => <article>Dashboard</article>);

  let routedRenders = 0;
  let iconConsumerRenders = 0;
  let composerActionsRenders = 0;
  let markdownRenders = 0;
  let toolRenders = 0;

  const session = {
    workspaceId,
    machineId: 'm-1',
    sessionId: 's-1',
  } as import('@lody/plugin-sdk').SessionRef;

  function RoutedProbe() {
    routedRenders++;
    return (
      <RoutedSurface
        workspaceId={workspaceId}
        pluginId="channel-probe"
        id="dashboard"
        kind="screen"
        params={{}}
      />
    );
  }

  function FileIconConsumer() {
    iconConsumerRenders++;
    const resolve = useContext(FileIconContext);
    return <span>{resolve?.('diagram.board') ?? 'default-icon'}</span>;
  }

  function ComposerActionsProbe() {
    composerActionsRenders++;
    return (
      <PluginComposerActions
        session={session}
        disabled={false}
        attachFiles={() => {}}
        insertText={() => {}}
      />
    );
  }

  function MarkdownProbe() {
    markdownRenders++;
    return (
      <TranscriptMarkdown
        target={{ session }}
        turnId="t-1"
        ordinal={0}
        streaming={false}
        text={'```chart\n1,2,3\n```'}
        render={(t) => t}
      />
    );
  }

  function ToolProbe() {
    toolRenders++;
    return (
      <TranscriptTool
        target={{ session }}
        call={{
          toolCallId: 'tc-1',
          toolName: 'bash',
          acpKind: 'execute',
          title: 'ls',
          status: 'completed',
          locations: [],
        }}
        raw={<span>raw-tool</span>}
      />
    );
  }

  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <>
          <RoutedProbe />
          <PluginFileIcons workspaceId={workspaceId}>
            <FileIconConsumer />
          </PluginFileIcons>
          <ComposerActionsProbe />
          <MarkdownProbe />
          <ToolProbe />
        </>
      );
    });

    const baseline = {
      routedRenders,
      iconConsumerRenders,
      composerActionsRenders,
      markdownRenders,
      toolRenders,
    };
    expect(container.textContent).toContain('Dashboard');

    // Publishing and updating sidebar session rows must NEVER wake RoutedSurface, PluginFileIcons,
    // PluginComposerActions, TranscriptMarkdown, or TranscriptTool.
    let detachRows!: () => void;
    await act(async () => {
      detachRows = publishPluginSidebarRows(workspaceId, [
        {
          session,
          title: 'Active conversation',
          status: 'busy',
          machinePresence: 'online',
          isMine: true,
          userId: 'u-1',
          archived: false,
          createdAt: 1,
          updatedAt: 2,
          pullRequests: [],
        },
      ]);
    });
    expect({
      routedRenders,
      iconConsumerRenders,
      composerActionsRenders,
      markdownRenders,
      toolRenders,
    }).toEqual(baseline);

    await act(async () => {
      detachRows();
    });
    expect({
      routedRenders,
      iconConsumerRenders,
      composerActionsRenders,
      markdownRenders,
      toolRenders,
    }).toEqual(baseline);

    // Registering a sidebar header item must NOT wake screen, fileEditor, composer action, or transcript consumers.
    await act(async () => {
      addShell('header', 'sidebar-chip', () => <span>Header</span>);
    });
    expect({
      routedRenders,
      iconConsumerRenders,
      composerActionsRenders,
      markdownRenders,
      toolRenders,
    }).toEqual(baseline);

    // Registering a transcript block fence renderer wakes TranscriptMarkdown without waking TranscriptTool.
    const transcript = createTranscriptSurfaces(
      {
        workspaceId,
        sourceKey: 'workspace',
        dev: { machineId: 'm-1' },
        pluginId: 'channel-probe',
        digest: 'v1',
      } as Parameters<typeof createTranscriptSurfaces>[0],
      scope.signal,
      { useLody: () => ({ drafts: { append: () => {} } }) } as never
    );
    await act(async () => {
      transcript.messages.renderBlock({
        id: 'chart',
        languages: ['chart'],
        Component: ({ code }) => <div data-testid="chart-block">{code.trim()}</div>,
      });
    });
    expect(container.querySelector('[data-testid="chart-block"]')?.textContent).toBe('1,2,3');
    expect(toolRenders).toBe(baseline.toolRenders);
    expect(routedRenders).toBe(baseline.routedRenders);
    expect(iconConsumerRenders).toBe(baseline.iconConsumerRenders);
    expect(composerActionsRenders).toBe(baseline.composerActionsRenders);
  } finally {
    scope.abort();
    await act(async () => root.unmount());
    container.remove();
  }
});

it('shares a single snapshot lease across equivalent targets with different property insertion orders', async () => {
  const { snapshotBindings } = await import('../src/plugins/raw-snapshots');
  const scope = new AbortController();
  let openCalls = 0;
  let releaseCalls = 0;
  const rawDoc = { title: 'Canonical Lease' };

  const source = {
    identity: () => [rawDoc],
    async open() {
      openCalls++;
      return {
        identity: [rawDoc],
        read: () => rawDoc,
        release: () => {
          releaseCalls++;
        },
      };
    },
  };

  const bindings = snapshotBindings(
    'ws-canonical-lease',
    'probe',
    scope.signal,
    () => source,
    () => () => {}
  );

  const targetA = {
    kind: 'session-meta' as const,
    session: {
      workspaceId: 'ws-canonical-lease',
      machineId: 'm-1',
      sessionId: 's-1',
    } as import('@lody/plugin-sdk').SessionRef,
  };

  // Reversed key order at both top level and nested `session` object.
  const targetB = {
    session: {
      sessionId: 's-1',
      machineId: 'm-1',
      workspaceId: 'ws-canonical-lease',
    } as import('@lody/plugin-sdk').SessionRef,
    kind: 'session-meta' as const,
  };

  function ConsumerA() {
    const res = bindings.useUnstableLodySnapshot(targetA, (s) => s.doc.title);
    return (
      <span data-testid="snap-a">{res.status === 'ready' ? String(res.data) : res.status}</span>
    );
  }

  function ConsumerB() {
    const res = bindings.useUnstableLodySnapshot(targetB, (s) => s.doc.title);
    return (
      <span data-testid="snap-b">{res.status === 'ready' ? String(res.data) : res.status}</span>
    );
  }

  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <>
          <ConsumerA />
          <ConsumerB />
        </>
      );
    });
    expect(container.querySelector('[data-testid="snap-a"]')?.textContent).toBe('Canonical Lease');
    expect(container.querySelector('[data-testid="snap-b"]')?.textContent).toBe('Canonical Lease');
    expect(openCalls).toBe(1);
    expect(releaseCalls).toBe(0);

    // Unmounting one consumer retains the shared lease for the remaining consumer.
    await act(async () => {
      root.render(
        <>
          {null}
          <ConsumerB />
        </>
      );
    });
    expect(openCalls).toBe(1);
    expect(releaseCalls).toBe(0);

    // Unmounting the last consumer releases the shared lease once.
    await act(async () => {
      root.render(null);
    });
    expect(releaseCalls).toBe(1);
  } finally {
    scope.abort();
    await act(async () => root.unmount());
    container.remove();
  }
});

it('completes slow (>2s) async useLodyQuery without self-aborting across catalog refreshes, preserves SWR ready data, and memoizes sync slices', async () => {
  const { lodyQueries } = await import('@lody/plugin-sdk');
  const { WorkspacePluginReads } = await import('../src/plugins/workspace-client');

  const workspaceId = 'ws-tla-query-liveness';
  const project = {
    workspaceId,
    machineId: 'm-1',
    projectId: 'proj-1',
  } as import('@lody/plugin-sdk').ProjectRef;
  const rootSession = {
    workspaceId,
    machineId: 'm-1',
    sessionId: 's-root',
    projectId: 'proj-1',
  } as import('@lody/plugin-sdk').SessionRef;
  const otherSession = {
    workspaceId,
    machineId: 'm-1',
    sessionId: 's-other',
    projectId: 'proj-1',
  } as import('@lody/plugin-sdk').SessionRef;

  const reads = new WorkspacePluginReads(workspaceId);
  const scope = new AbortController();
  const bindings = reads.bindings(scope.signal, 'worktrees');

  let gitCalls = 0;
  let gitAborts = 0;
  let currentBranch = 'feat/tla-liveness';
  let gitDelayMs = 5_000;
  let turnVersion = 1;
  let turnCalls = 0;

  const makeSummary = (
    ref: import('@lody/plugin-sdk').SessionRef,
    updatedAt: number
  ): import('@lody/plugin-sdk').SessionSummary => ({
    session: ref,
    project,
    title: ref.sessionId,
    status: 'busy',
    machinePresence: 'online',
    isMine: true,
    userId: 'u-1',
    archived: false,
    createdAt: 1_000,
    updatedAt,
    pullRequests: [],
  });

  const publishWorkspaceTick = (opts: {
    rootUpdatedAt: number;
    otherUpdatedAt: number;
    pluginTick: number;
  }) => {
    reads.publish({
      projects: [{ project, name: 'Lody' }],
      machines: [
        {
          machine: { workspaceId, machineId: 'm-1' } as never,
          name: 'Dev Box',
          presence: 'online',
          agentConfigs: [],
        },
      ],
      worktrees: [
        {
          path: '/repo/.worktrees/w1',
          branch: 'feat/w1',
          locked: false,
          rootSession,
        },
      ],
      schedules: [
        {
          scheduleId: 'sched-1',
          title: `Hourly #${opts.pluginTick}`,
          enabled: true,
          machine: { workspaceId, machineId: 'm-1' } as never,
        },
      ],
      plugins: [
        {
          pluginId: 'worktrees',
          title: 'Worktrees',
          version: `0.1.${opts.pluginTick}`,
          enabled: true,
          state: 'running',
          clientDigest: `d-${opts.pluginTick}`,
          machine: { workspaceId, machineId: 'm-1' } as never,
        },
      ],
      sessions: [
        makeSummary(rootSession, opts.rootUpdatedAt),
        makeSummary(otherSession, opts.otherUpdatedAt),
      ],
      git: async () => {
        gitCalls += 1;
        const delay = gitDelayMs;
        const branchAtCall = currentBranch;
        await new Promise<void>((resolve) => {
          setTimeout(resolve, delay);
        });
        return {
          hasRepository: true,
          branch: branchAtCall,
          baseBranch: 'main',
          dirty: true,
        };
      },
      history: async (_s, id, _input, reqSignal) => {
        reqSignal.addEventListener('abort', () => {
          gitAborts += 1;
        });
        if (id === 'sessionTurns') {
          turnCalls += 1;
          const v = turnVersion;
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 100);
          });
          return {
            items: [
              {
                turnId: `turn-v${v}`,
                role: 'assistant',
                createdAt: 1_000,
                finished: true,
                previewText: `Turn v${v}`,
                proseMarkdown: `Turn v${v}`,
                toolCalls: [],
                subagentRuns: [],
              },
            ],
          };
        }
        return null;
      },
    });
  };

  const seenGitStatuses: string[] = [];
  const seenTurnStatuses: string[] = [];
  const worktreeDataRefs: unknown[] = [];
  let triggerLocalRerender: (() => void) | null = null;
  let triggerGitRefresh: (() => void) | null = null;
  let setWorktreeLimit: ((limit: number) => void) | null = null;

  function QueryProbe() {
    const [, setTick] = useState(0);
    const [limit, setLimit] = useState(50);
    triggerLocalRerender = () => setTick((n) => n + 1);
    setWorktreeLimit = setLimit;

    const git = bindings.useLodyQuery(project, lodyQueries.gitState);
    const turns = bindings.useLodyQuery(rootSession, lodyQueries.sessionTurns, { limit: 10 });
    const worktrees = bindings.useLodyQuery(project, lodyQueries.worktrees, { limit });

    seenGitStatuses.push(git.status);
    seenTurnStatuses.push(turns.status);
    if (worktrees.status === 'ready') {
      worktreeDataRefs.push(worktrees.data);
      triggerGitRefresh = git.status === 'ready' ? git.refresh : null;
    }

    return (
      <div>
        <span data-testid="git-status">
          {git.status === 'ready' ? `ready:${git.data.branch}` : git.status}
        </span>
        <span data-testid="turns-status">
          {turns.status === 'ready' ? `ready:${turns.data.items[0]?.turnId}` : turns.status}
        </span>
        <span data-testid="worktrees-status">
          {worktrees.status === 'ready'
            ? `ready:${worktrees.data.items.length}`
            : `${worktrees.status}:${worktrees.status === 'error' ? worktrees.message : ''}`}
        </span>
      </div>
    );
  }

  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  vi.useFakeTimers();

  try {
    publishWorkspaceTick({ rootUpdatedAt: 10, otherUpdatedAt: 10, pluginTick: 1 });

    await act(async () => {
      root.render(<QueryProbe />);
    });
    expect(container.querySelector('[data-testid="git-status"]')?.textContent).toBe('loading');
    expect(gitCalls).toBe(1);

    // Advance 100ms so initial sessionTurns settles, while 5000ms gitState stays in flight.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });
    expect(container.querySelector('[data-testid="turns-status"]')?.textContent).toBe(
      'ready:turn-v1'
    );
    expect(container.querySelector('[data-testid="git-status"]')?.textContent).toBe('loading');

    // Simulate two 2-second catalog refreshes + unrelated session/schedule updates at t=2s and t=4s.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
      publishWorkspaceTick({ rootUpdatedAt: 10, otherUpdatedAt: 20, pluginTick: 2 });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
      publishWorkspaceTick({ rootUpdatedAt: 10, otherUpdatedAt: 30, pluginTick: 3 });
    });

    // Neither gitState nor sessionTurns restarted or flashed back to loading on unrelated updates.
    expect(gitCalls).toBe(1);
    expect(turnCalls).toBe(1);
    expect(gitAborts).toBe(0);
    expect(container.querySelector('[data-testid="turns-status"]')?.textContent).toBe(
      'ready:turn-v1'
    );

    // Finish the 5000ms slow gitState RPC: settles cleanly to ready!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(container.querySelector('[data-testid="git-status"]')?.textContent).toBe(
      'ready:feat/tla-liveness'
    );

    // Target session updates -> sessionTurns revalidates in background WITHOUT flashing loading (SWR).
    seenTurnStatuses.length = 0;
    turnVersion = 2;
    await act(async () => {
      publishWorkspaceTick({ rootUpdatedAt: 99, otherUpdatedAt: 30, pluginTick: 3 });
    });
    expect(container.querySelector('[data-testid="turns-status"]')?.textContent).toBe(
      'ready:turn-v1'
    );
    expect(seenTurnStatuses).not.toContain('loading');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });
    expect(container.querySelector('[data-testid="turns-status"]')?.textContent).toBe(
      'ready:turn-v2'
    );
    expect(seenTurnStatuses).not.toContain('loading');

    // Manual refresh() on gitState revalidates in background while retaining ready data.
    gitDelayMs = 80;
    currentBranch = 'feat/tla-refreshed';
    seenGitStatuses.length = 0;
    await act(async () => {
      triggerGitRefresh!();
    });
    expect(container.querySelector('[data-testid="git-status"]')?.textContent).toBe(
      'ready:feat/tla-liveness'
    );
    expect(seenGitStatuses).not.toContain('loading');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(container.querySelector('[data-testid="git-status"]')?.textContent).toBe(
      'ready:feat/tla-refreshed'
    );

    // Local component re-render reuses memoized sync useLodyQuery result without re-cloning.
    const countBeforeLocalRerender = worktreeDataRefs.length;
    await act(async () => {
      triggerLocalRerender!();
    });
    expect(worktreeDataRefs.at(-1)).toBe(worktreeDataRefs[countBeforeLocalRerender - 1]);

    // Invalid sync pagination input returns status: 'error' instead of throwing during render.
    await act(async () => {
      setWorktreeLimit!(0);
    });
    expect(container.querySelector('[data-testid="worktrees-status"]')?.textContent).toContain(
      'error:'
    );
  } finally {
    vi.useRealTimers();
    scope.abort();
    await act(async () => root.unmount());
    container.remove();
  }
});

it('makes forward progress on useUnstableLodySnapshot during continuous token streaming and converges on the final token', async () => {
  const { snapshotBindings } = await import('../src/plugins/raw-snapshots');

  const scope = new AbortController();
  let triggerInvalidate = () => {};
  let streamedToken = 1;
  let readCalls = 0;

  const sessionRef = {
    workspaceId: 'ws-stream-liveness',
    machineId: 'm-1',
    sessionId: 's-stream',
  } as import('@lody/plugin-sdk').SessionRef;

  const source = {
    identity: () => ['ws-stream-liveness', 's-stream'],
    async open(_target: unknown, notify: () => void) {
      triggerInvalidate = notify;
      return {
        identity: ['ws-stream-liveness', 's-stream'],
        async read() {
          readCalls += 1;
          const capturedToken = streamedToken;
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 40);
          });
          return {
            turns: [
              {
                id: 'turn-1',
                role: 'assistant',
                timestamp: '2027-01-01T00:00:00.000Z',
                proseMarkdown: `token-${capturedToken}`,
              },
            ],
          };
        },
      };
    },
  };

  const bindings = snapshotBindings(
    'ws-stream-liveness',
    'probe',
    scope.signal,
    () => source,
    () => () => {}
  );

  const target = {
    kind: 'session-transcript' as const,
    session: sessionRef,
    limit: 10,
  };

  const observedValues: string[] = [];

  function StreamConsumer() {
    const snap = bindings.useUnstableLodySnapshot(target, (s) => {
      const turns = (s.doc as { turns?: Array<{ proseMarkdown?: string }> }).turns;
      return turns?.[0]?.proseMarkdown ?? 'empty';
    });
    const rendered = snap.status === 'ready' ? `ready:${snap.data}` : snap.status;
    observedValues.push(rendered);
    return <span data-testid="stream-snap">{rendered}</span>;
  }

  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  vi.useFakeTimers();

  try {
    await act(async () => {
      root.render(<StreamConsumer />);
    });
    expect(container.querySelector('[data-testid="stream-snap"]')?.textContent).toBe('loading');
    expect(readCalls).toBe(1);

    // Fire continuous streaming invalidations at t=15ms and t=30ms WHILE the 40ms read #1 is in flight!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15);
      streamedToken = 2;
      triggerInvalidate();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15);
      streamedToken = 3;
      triggerInvalidate();
    });

    // At t=45ms, read #1 finishes and MUST commit ready:token-1 (fixing TLA-ts Violation 6 starvation)
    // AND kick off a trailing read for the latest streamed token!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15);
    });
    expect(container.querySelector('[data-testid="stream-snap"]')?.textContent).toBe(
      'ready:token-1'
    );
    expect(readCalls).toBe(2);

    // Stream two more tokens (4 and 5) while read #2 is in flight, then stop streaming.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
      streamedToken = 4;
      triggerInvalidate();
      streamedToken = 5;
      triggerInvalidate();
    });

    // Let read #2 (commits token-3) and trailing read #3 (commits final token-5) settle.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(container.querySelector('[data-testid="stream-snap"]')?.textContent).toBe(
      'ready:token-5'
    );
    const settledReads = readCalls;

    // Once streaming stops, zero further background reads occur.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(readCalls).toBe(settledReads);
    expect(observedValues).toContain('ready:token-1');
    expect(observedValues.at(-1)).toBe('ready:token-5');
  } finally {
    vi.useRealTimers();
    scope.abort();
    await act(async () => root.unmount());
    container.remove();
  }
});

it('keeps idle ClientPluginHostProvider quiet with zero 2s catalog polls, polls conditionally when Settings -> Plugins opens, and refreshes immediately on plugin__* MCP tool completion', async () => {
  const { Provider, createStore } = await import('jotai');
  const { getMachineRoomId, getSessionRoomId } = await import('@lody/shared');
  const { DEFAULT_TRIAGE_SETTINGS, FEEDBACK_TRIAGE_MANIFEST } =
    await import('@lody/shared/plugins/feedback-triage');
  const {
    developerModeEnabledAtom,
    internalExtensionsBetaEnabledAtom,
    settingsActiveTabAtom,
    settingsDialogOpenAtom,
  } = await import('../src/atoms/settings');
  const { localProbeResultAtom } = await import('../src/atoms/local-probe');
  const { runtimeAtom } = await import('../src/atoms/runtime');
  const { userAtom } = await import('../src/atoms');
  const { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } =
    await import('../src/atoms/workspace-context');
  const { docMetaCacheReadyAtom, sessionMetaCacheAtom } = await import('../src/atoms/doc-meta');
  const { AuthenticatedConvexContext } = await import('../src/hooks/use-authenticated-convex');
  const { SettingsStoryProviders } = await import('../src/stories/settings-story-shell');
  const {
    resetBuiltinClientPluginConfigCache,
    setBuiltinClientPluginEnabled,
  } = await import('../src/plugins/builtins/catalog');
  const { ClientPluginHostProvider } = await import('../src/plugins/client-host-provider');
  const { NativePluginRow, PluginSidebar } = await import('../src/plugins/shell-surfaces');
  const { PluginTurnTransitions } = await import('../src/plugins/session-events');
  const { registerPluginDraftComposer } = await import('../src/plugins/workspace-navigation');
  const { createTestI18n, withTestI18n } = await import('./test-i18n');

  const workspaceId = 'settings-story-workspace';
  const machineId = 'm-tanstack-1' as import('@lody/shared').MachineId;
  const userId = 'settings-story-user';
  resetBuiltinClientPluginConfigCache();
  setBuiltinClientPluginEnabled(workspaceId, 'feedback-triage', false);
  setBuiltinClientPluginEnabled(workspaceId, 'instabox', false);

  mockedVisibleMachines.machines = new Map([
    [
      machineId,
      {
        id: machineId,
        name: 'Primary Mac',
        ownerUserId: userId,
        cliVersion: '0.128.0',
        os: 'darwin',
        sessions: [],
      },
    ],
  ]);
  mockedVisibleMachines.accessByMachineId = new Map([[machineId, { ownerUserId: userId }]]);

  let catalogCalls = 0;
  let deckCalls = 0;
  let pendingCardsCount = 1;
  let triageDaemonEnabled = false;

  const runtime = {
    accountId: userId,
    workspaceId: workspaceId as import('@lody/shared').WorkspaceId,
    workspaceSlug: 'lody',
    contentMode: 'plaintext',
    repo: {
      openFlockDoc: async () => ({
        flock: {
          scan: () => [],
          subscribe: () => () => {},
        },
      }),
    },
    requestPlugin: async (_m: string, req: { method: string; params?: Record<string, unknown> }) => {
      if (req.method === 'plugin/catalog') {
        catalogCalls += 1;
        return {
          transport: 'local' as const,
          type: 'plugin/catalog' as const,
          installations: [
            {
              source: { kind: 'builtin' as const },
              manifest: FEEDBACK_TRIAGE_MANIFEST,
              enabled: triageDaemonEnabled,
              invalidations: 0,
            },
          ],
        };
      }
      if (req.method === 'plugin/query') {
        deckCalls += 1;
        return {
          transport: 'local' as const,
          type: 'plugin/query' as const,
          data: {
            cards: [],
            counts: {
              pending: pendingCardsCount,
              skipped: 0,
              dispatched: 0,
              archived: 0,
              github_issue: pendingCardsCount,
              github_pr: 0,
              lody_feedback: 0,
              custom: 0,
            },
            settings: DEFAULT_TRIAGE_SETTINGS,
          },
        };
      }
      throw new Error(`Unexpected RPC method: ${req.method}`);
    },
  } as unknown as import('../src/atoms/runtime').WorkspaceRuntime;

  const store = createStore();
  store.set(developerModeEnabledAtom, true);
  store.set(internalExtensionsBetaEnabledAtom, true);
  store.set(userAtom, { id: userId, name: 'Zixuan Chen', email: 'zixuan@example.com' } as never);
  store.set(currentWorkspaceIdAtom, workspaceId as never);
  store.set(currentWorkspaceSlugAtom, 'lody');
  store.set(localProbeResultAtom, { status: 'connected', machineId } as never);
  store.set(runtimeAtom, runtime);
  store.set(docMetaCacheReadyAtom, true);
  store.set(sessionMetaCacheAtom, {
    [getSessionRoomId('s-active' as never)]: {
      id: 's-active',
      machineId,
      userId,
      title: 'Active thread',
      createdAt: '2027-01-01T00:00:00.000Z',
      isArchived: false,
      status: { type: 'idle' },
    } as never,
    [getMachineRoomId(machineId)]: {
      id: machineId,
      ownerUserId: userId,
    } as never,
  });

  const admission = new AbortController();
  const i18n = createTestI18n();

  let toolCardRenders = 0;
  let blockRenders = 0;
  const appendedItems: unknown[] = [];
  const unregisterDraft = registerPluginDraftComposer(workspaceId, 's-active', (item) => {
    appendedItems.push(item);
  });

  const scope = new AbortController();
  const customTranscript = createTranscriptSurfaces(
    {
      workspaceId,
      sourceKey: 'workspace',
      dev: { machineId },
      pluginId: 'render-isolation-probe',
      digest: 'v1',
    } as Parameters<typeof createTranscriptSurfaces>[0],
    scope.signal,
    {
      appendToDraft: (_session, item) => appendedItems.push(item),
      useLody: () => {
        throw new Error('BlockContent/ToolContent must not invoke useLody() when appendToDraft is bound');
      },
    } as never
  );
  customTranscript.messages.renderBlock({
    id: 'iso-block',
    languages: ['iso'],
    Component: ({ code, appendToDraft }) => {
      blockRenders += 1;
      return (
        <button
          type="button"
          data-testid="iso-block-btn"
          onClick={() => appendToDraft({ kind: 'text', text: code.trim() })}
        >
          {code.trim()}
        </button>
      );
    },
  });
  customTranscript.tools.matchRender({
    id: 'iso-tool',
    match: { toolNames: ['iso_tool'] },
    Component: ({ call, appendToDraft }) => {
      toolCardRenders += 1;
      return (
        <button
          type="button"
          data-testid="iso-tool-btn"
          onClick={() => appendToDraft({ kind: 'text', text: call.title })}
        >
          {call.title}
        </button>
      );
    },
  });

  const activeSessionRef = {
    workspaceId,
    machineId,
    sessionId: 's-active',
  } as import('@lody/plugin-sdk').SessionRef;

  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  vi.useFakeTimers();

  try {
    // Note: SettingsStoryProviders intentionally has NO QueryClientProvider; EnsureQueryClientProvider
    // inside ClientPluginHostProvider provides the QueryClient automatically.
    await act(async () => {
      root.render(
        <SettingsStoryProviders>
          <AuthenticatedConvexContext.Provider
            value={{
              authSessionId: 'tq-plugin-auth',
              isAuthenticated: true,
              isLoading: false,
              isRecovering: false,
              confirmedUnauthenticated: false,
              claimAutomaticCommand: () => false,
              requestAuthRecovery: () => {},
            }}
          >
            <Provider store={store}>
              {withTestI18n(
                <ClientPluginHostProvider
                  admission={{
                    workspaceId,
                    storageNamespace: 'tq-ns',
                    signal: admission.signal,
                  }}
                >
                  <PluginSidebar workspaceId={workspaceId} activeSessionId="s-active">
                    <NativePluginRow sessionId="s-active" active kind="trailing" />
                  </PluginSidebar>
                  <TranscriptMarkdown
                    target={{ session: activeSessionRef }}
                    turnId="t-iso"
                    ordinal={0}
                    streaming={false}
                    text={'```iso\nhello-draft\n```'}
                    render={(t) => t}
                  />
                  <TranscriptTool
                    target={{ session: activeSessionRef }}
                    call={{
                      toolCallId: 'tc-iso',
                      toolName: 'iso_tool',
                      acpKind: 'other',
                      title: 'tool-draft',
                      status: 'completed',
                      locations: [],
                    }}
                    raw={<span>raw</span>}
                  />
                </ClientPluginHostProvider>,
                i18n
              )}
            </Provider>
          </AuthenticatedConvexContext.Provider>
        </SettingsStoryProviders>
      );
    });
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }

    // 1. Initial plugin/catalog ran once; advancing 10s while idle with closed Settings issues ZERO 2s polls!
    expect(catalogCalls).toBe(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(catalogCalls).toBe(1);

    // 2. Background SessionMeta ticks on other sessions cause ZERO re-renders of BlockContent / ToolContent,
    // and lightweight appendToDraft works without calling useLody() / usePluginCommandBindings.
    const baselineBlockRenders = blockRenders;
    const baselineToolRenders = toolCardRenders;
    for (let tick = 1; tick <= 5; tick += 1) {
      await act(async () => {
        store.set(sessionMetaCacheAtom, (prev) => ({
          ...prev,
          [getSessionRoomId(`s-bg-${tick}` as never)]: {
            id: `s-bg-${tick}`,
            machineId,
            userId,
            title: `Background ${tick}`,
            createdAt: '2027-01-01T00:01:00.000Z',
            isArchived: false,
            status: { type: 'running' },
          } as never,
        }));
      });
    }
    expect(blockRenders).toBe(baselineBlockRenders);
    expect(toolCardRenders).toBe(baselineToolRenders);

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="iso-block-btn"]')!.click();
      container.querySelector<HTMLButtonElement>('[data-testid="iso-tool-btn"]')!.click();
    });
    expect(appendedItems).toEqual([
      { kind: 'text', text: 'hello-draft' },
      { kind: 'text', text: 'tool-draft' },
    ]);

    // 3. Opening Settings -> Plugins turns on conditional 2s polling; closing it stops polling immediately.
    triageDaemonEnabled = true;
    await act(async () => {
      store.set(settingsActiveTabAtom, 'plugins');
      store.set(settingsDialogOpenAtom, true);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_100);
    });
    expect(catalogCalls).toBe(2);

    await act(async () => {
      store.set(settingsDialogOpenAtom, false);
    });
    const callsAfterClosingSettings = catalogCalls;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
    });
    expect(catalogCalls).toBe(callsAfterClosingSettings);

    // 4. Enable feedback-triage in workspace so SidebarPendingBadge mounts useQuery(getDeck),
    // then complete a `plugin__feedback-triage__upsert_card` MCP tool while Settings is closed:
    // event-driven invalidation immediately refreshes both getDeck and plugin/catalog!
    await act(async () => {
      setBuiltinClientPluginEnabled(workspaceId, 'feedback-triage', true);
    });
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(deckCalls).toBe(1);
    expect(container.textContent).toContain('1');

    pendingCardsCount = 4;
    const transitions = new PluginTurnTransitions();
    const turnSession = { id: 's-active' as never, machineId, project: undefined };
    transitions.observe(workspaceId, turnSession, []);
    await act(async () => {
      transitions.observe(workspaceId, turnSession, [
        {
          id: 't-mcp-1',
          role: 'assistant',
          timestamp: '2027-01-01T00:02:00.000Z',
          finished: false,
          fileDiff: [],
          items: [
            {
              type: 'tool_call',
              toolCallId: 'tc-upsert-1',
              title: 'plugin__feedback-triage__upsert_card',
              rawInput: {},
              rawOutput: { ok: true },
              status: 'completed',
              _meta: {
                toolName: 'plugin__feedback-triage__upsert_card',
              },
            } as never,
          ],
        },
      ]);
      for (let i = 0; i < 4; i += 1) {
        await Promise.resolve();
      }
    });

    expect(deckCalls).toBeGreaterThanOrEqual(2);
    expect(container.textContent).toContain('4');
  } finally {
    vi.useRealTimers();
    unregisterDraft();
    scope.abort();
    admission.abort();
    mockedVisibleMachines.machines = new Map();
    mockedVisibleMachines.accessByMachineId = new Map();
    setBuiltinClientPluginEnabled(workspaceId, 'feedback-triage', false);
    resetBuiltinClientPluginConfigCache();
    await act(async () => root.unmount());
    container.remove();
  }
});

it('renders @lody/ui AlertDialog for composer.beforeSend and lody.ui.confirm without calling window.confirm, handling Escape and AbortSignal teardown', async () => {
  const { PluginConfirmDialogProvider, setPluginConfirmHandlerForTests } =
    await import('../src/plugins/plugin-confirm-dialog');
  const { prepareInteractivePrompt, registerComposerTransform } =
    await import('../src/plugins/composer-before-send');
  const { pluginUi } = await import('../src/plugins/plugin-ui');
  const { createTestI18n, withTestI18n } = await import('./test-i18n');

  setPluginConfirmHandlerForTests(null);
  const windowConfirmSpy = vi.spyOn(window, 'confirm').mockImplementation(() => {
    throw new Error('window.confirm must not be called');
  });
  const i18n = createTestI18n();
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const transformScope = new AbortController();

  try {
    await act(async () => {
      root.render(
        withTestI18n(
          <PluginConfirmDialogProvider>
            <div data-testid="host-child" />
          </PluginConfirmDialogProvider>,
          i18n
        )
      );
    });

    registerComposerTransform(
      'ws-dialog-test',
      transformScope.signal,
      ({ text }) => `${text} [rewritten]`
    );

    // 1. Pressing Escape dismisses the beforeSend AlertDialog and cancels submission cleanly.
    let escapeOutcome: { text: string; changed: boolean } | undefined | 'pending' = 'pending';
    await act(async () => {
      void prepareInteractivePrompt(
        'ws-dialog-test',
        'ship release',
        new AbortController().signal
      ).then((res) => {
        escapeOutcome = res;
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    const dialogBeforeEscape = document.querySelector<HTMLElement>('[data-lody-dialog-content]');
    expect(dialogBeforeEscape).not.toBeNull();
    expect(dialogBeforeEscape?.querySelector('pre')?.textContent).toBe(
      'ship release [rewritten]'
    );

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(escapeOutcome).toBeUndefined();
    expect(document.querySelector('[data-lody-dialog-content]')).toBeNull();

    // 2. Clicking Send in the AlertDialog approves the modified prompt.
    let approvedOutcome: { text: string; changed: boolean } | undefined;
    await act(async () => {
      void prepareInteractivePrompt(
        'ws-dialog-test',
        'ship release',
        new AbortController().signal
      ).then((res) => {
        approvedOutcome = res;
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    const confirmDialog = document.querySelector<HTMLElement>('[data-lody-dialog-content]')!;
    expect(confirmDialog).not.toBeNull();
    const sendBtn = [...confirmDialog.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Send')
    )!;
    expect(sendBtn).toBeDefined();
    await act(async () => {
      sendBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(approvedOutcome).toEqual({ changed: true, text: 'ship release [rewritten]' });

    // 3. lody.ui.confirm queues requests in FIFO order and resolves false on Cancel or signal abort.
    const uiScopeA = new AbortController();
    const uiScopeB = new AbortController();
    const uiA = pluginUi('Deploy Guard', uiScopeA.signal);
    const uiB = pluginUi('Cleanup Guard', uiScopeB.signal);

    let firstAnswer: boolean | undefined;
    let secondAnswer: boolean | undefined;
    let thirdAnswer: boolean | undefined;
    await act(async () => {
      void uiA.confirm('Approve production deploy?').then((ok) => {
        firstAnswer = ok;
      });
      void uiA.confirm('Keep previous release snapshot?').then((ok) => {
        secondAnswer = ok;
      });
      void uiB.confirm('Abort on plugin disable?').then((ok) => {
        thirdAnswer = ok;
      });
      await Promise.resolve();
    });

    const firstDialog = document.querySelector<HTMLElement>('[data-lody-dialog-content]')!;
    expect(firstDialog.textContent).toContain('Deploy Guard');
    expect(firstDialog.textContent).toContain('Approve production deploy?');
    const confirmBtn = [...firstDialog.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Confirm')
    )!;
    await act(async () => {
      confirmBtn.click();
      await Promise.resolve();
    });
    expect(firstAnswer).toBe(true);

    const secondDialog = document.querySelector<HTMLElement>('[data-lody-dialog-content]')!;
    expect(secondDialog.textContent).toContain('Keep previous release snapshot?');
    const cancelBtn = [...secondDialog.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Cancel')
    )!;
    await act(async () => {
      cancelBtn.click();
      await Promise.resolve();
    });
    expect(secondAnswer).toBe(false);

    const thirdDialog = document.querySelector<HTMLElement>('[data-lody-dialog-content]')!;
    expect(thirdDialog.textContent).toContain('Abort on plugin disable?');
    await act(async () => {
      uiScopeB.abort();
      await Promise.resolve();
    });
    expect(thirdAnswer).toBe(false);
    expect(document.querySelector('[data-lody-dialog-content]')).toBeNull();
    expect(windowConfirmSpy).not.toHaveBeenCalled();
  } finally {
    transformScope.abort();
    windowConfirmSpy.mockRestore();
    await act(async () => root.unmount());
    container.remove();
  }
});

it('renders screens.add sidebar NavButton rows in order with icons, trailing badges, active route state, and router-less safety', async () => {
  const {
    RouterProvider,
    createMemoryHistory,
    createRootRoute,
    createRoute,
    createRouter,
  } = await import('@tanstack/react-router');
  const { Layers } = await import('lucide-react');
  const { createProductionSurfaces } = await import('../src/plugins/surface-factory');
  const { PluginSidebar } = await import('../src/plugins/shell-surfaces');
  const { createTestI18n, withTestI18n } = await import('./test-i18n');

  const workspaceId = 'ws-screens-nav';
  const scope = new AbortController();
  const i18n = createTestI18n();
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);

  const entry = {
    workspaceId,
    sourceKey: 'workspace' as const,
    pluginId: 'navigator',
    digest: 'v1',
    dev: {
      workspaceId,
      machineId: 'm-1',
      owner: true,
      manifest: { id: 'navigator', title: 'Navigator', version: '1.0.0' },
    },
  } as Parameters<typeof createProductionSurfaces>[0];

  const surfaces = createProductionSurfaces(
    entry,
    scope.signal,
    {} as Parameters<typeof createProductionSurfaces>[2],
    { url: (rel) => `blob:test/${rel}` }
  );

  surfaces.screens.add({
    id: 'later',
    title: () => 'Second Screen',
    nav: 'sidebar',
    order: 20,
    icon: Layers,
    trailing: ({ workspace }) => <span data-testid="later-badge">{workspace.workspaceId}:7</span>,
    Component: () => <div>Later body</div>,
  });
  surfaces.screens.add({
    id: 'earlier',
    title: 'First Screen',
    nav: 'sidebar',
    order: 5,
    icon: 'icons/first.svg',
    Component: () => <div>Earlier body</div>,
  });
  surfaces.screens.add({
    id: 'hidden',
    title: 'Command Only Screen',
    Component: () => <div>Hidden body</div>,
  });

  try {
    // 1. Router-less <PluginSidebar> renders native NavButton rows in order without throwing or raw <h3>.
    await act(async () => {
      root.render(
        withTestI18n(
          <PluginSidebar workspaceId={workspaceId}>
            <div data-testid="sidebar-children" />
          </PluginSidebar>,
          i18n
        )
      );
    });
    expect(container.querySelector('h3')).toBeNull();
    const navEl = container.querySelector('nav')!;
    expect(navEl).not.toBeNull();
    const buttons = [...navEl.querySelectorAll<HTMLButtonElement>('button')];
    expect(buttons.map((b) => b.textContent?.trim())).toEqual(['First Screen', 'Second Screen']);
    expect(navEl.querySelector('img')?.getAttribute('src')).toBe('blob:test/icons/first.svg');
    expect(navEl.querySelector('svg')).not.toBeNull();
    expect(navEl.querySelector('[data-testid="later-badge"]')?.textContent).toBe(
      `${workspaceId}:7`
    );

    // 2. Inside a RouterProvider, active route matches the current screen and clicking navigates cleanly.
    const rootRoute = createRootRoute({
      component: () =>
        withTestI18n(
          <PluginSidebar workspaceId={workspaceId}>
            <div data-testid="sidebar-children" />
          </PluginSidebar>,
          i18n
        ),
    });
    const screenRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: '/$workspaceName/p/$pluginId/$screenId',
      component: () => null,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([screenRoute]),
      history: createMemoryHistory({ initialEntries: ['/acme/p/navigator/later'] }),
    });
    await router.load();

    await act(async () => {
      root.render(<RouterProvider router={router} />);
    });
    const routedButtons = [...container.querySelectorAll<HTMLButtonElement>('nav button')];
    expect(routedButtons).toHaveLength(2);
    const firstClassOnLaterRoute = routedButtons[0]!.className;
    const secondClassOnLaterRoute = routedButtons[1]!.className;
    // Only the active button ("Second Screen") carries the selected class token (`x11ez73y` vs hover).
    const firstTokensBefore = new Set(firstClassOnLaterRoute.split(/\s+/));
    const selectedOnlyTokens = secondClassOnLaterRoute
      .split(/\s+/)
      .filter((token) => !firstTokensBefore.has(token));
    expect(selectedOnlyTokens.length).toBeGreaterThan(0);

    await act(async () => {
      routedButtons[0]!.click();
      await router.latestLoadPromise;
    });
    expect(router.state.location.pathname).toBe('/acme/p/navigator/earlier');
    const updatedButtons = [...container.querySelectorAll<HTMLButtonElement>('nav button')];
    expect(updatedButtons[0]!.className).not.toBe(firstClassOnLaterRoute);
    expect(updatedButtons[1]!.className).not.toBe(secondClassOnLaterRoute);
    // The selected token moved from "Second Screen" onto "First Screen".
    const movedSelectedTokens = selectedOnlyTokens.filter(
      (token) =>
        updatedButtons[0]!.classList.contains(token) &&
        !updatedButtons[1]!.classList.contains(token)
    );
    expect(movedSelectedTokens.length).toBeGreaterThan(0);
  } finally {
    scope.abort();
    await act(async () => root.unmount());
    container.remove();
  }
});

it('keeps TranscriptMarkdown blockIds stable across streaming CommonMark fences while leaving blockquotes, lists, and indented code intact', async () => {
  const { createTranscriptSurfaces, TranscriptMarkdown } =
    await import('../src/plugins/transcript-surfaces');

  const scope = new AbortController();
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const session = { workspaceId: 'ws-mdast', machineId: 'm-1', sessionId: 's-1' };

  const { messages } = createTranscriptSurfaces(
    {
      workspaceId: 'ws-mdast',
      dev: { machineId: 'm-1' },
      pluginId: 'mermaid-ext',
      digest: 'v1',
    } as Parameters<typeof createTranscriptSurfaces>[0],
    scope.signal,
    { appendToDraft: () => {}, useLody: () => ({ drafts: {} }) } as unknown as Parameters<
      typeof createTranscriptSurfaces
    >[2]
  );

  messages.renderBlock({
    id: 'mermaid',
    languages: ['mermaid'],
    Component: ({ blockId, streaming, code, meta }) => (
      <div data-testid={blockId} data-streaming={String(streaming)} data-meta={meta ?? ''}>
        {code}
      </div>
    ),
  });

  const prefixProse = [
    '> ```mermaid',
    '> quoted-->untouched',
    '> ```',
    '',
    '    ```mermaid',
    '    indented-->untouched',
    '    ```',
    '',
    '- bullet',
    '  ```mermaid',
    '  listed-->untouched',
    '  ```',
    '',
  ].join('\n');

  try {
    // Stream an unclosed 4-backtick mermaid block containing an inner 3-backtick line.
    const streamingChunk = `${prefixProse}\`\`\`\`mermaid title="flow"\ngraph TD\n\`\`\`\n  A-->B`;
    await act(async () => {
      root.render(
        <TranscriptMarkdown
          target={{ session: session as never }}
          turnId="t-ast"
          ordinal={0}
          streaming
          text={streamingChunk}
          render={(chunk) => <article data-prose="">{chunk}</article>}
        />
      );
    });

    const blockNode = container.querySelector<HTMLElement>('[data-testid="t-ast:block:0"]')!;
    expect(blockNode).not.toBeNull();
    expect(blockNode.dataset.streaming).toBe('true');
    expect(blockNode.dataset.meta).toBe('title="flow"');
    const proseText = container.querySelector('[data-prose]')?.textContent ?? '';
    expect(proseText).toContain('> ```mermaid\n> quoted-->untouched\n> ```');
    expect(proseText).toContain('    ```mermaid\n    indented-->untouched\n    ```');
    expect(proseText).toContain('- bullet\n  ```mermaid\n  listed-->untouched\n  ```');

    // Close the 4-backtick block and stream a second ~~~mermaid fence: mount identity stays preserved.
    const closedPlusSecond = `${streamingChunk}\n\`\`\`\`\n\n~~~mermaid\ngraph LR\n  C-->D`;
    await act(async () => {
      root.render(
        <TranscriptMarkdown
          target={{ session: session as never }}
          turnId="t-ast"
          ordinal={0}
          streaming
          text={closedPlusSecond}
          render={(chunk) => <article data-prose="">{chunk}</article>}
        />
      );
    });

    expect(container.querySelector('[data-testid="t-ast:block:0"]')).toBe(blockNode);
    expect(blockNode.dataset.streaming).toBe('false');
    const secondNode = container.querySelector<HTMLElement>('[data-testid="t-ast:block:1"]')!;
    expect(secondNode).not.toBeNull();
    expect(secondNode.dataset.streaming).toBe('true');
  } finally {
    scope.abort();
    await act(async () => root.unmount());
    container.remove();
  }
});

it('groups two-half extensions into one unified card, drills into inline apiKey onboarding on toggle ON, surfaces active daemon pills when workspace turns OFF, and unifies pluginId deep links', async () => {
  await import('../src/i18n');
  const { Provider, createStore } = await import('jotai');
  const { Toast } = await import('@lody/ui');
  const { FEEDBACK_TRIAGE_MANIFEST } = await import('@lody/shared/plugins/feedback-triage');
  const { developerModeEnabledAtom, internalExtensionsBetaEnabledAtom } =
    await import('../src/atoms/settings');
  const { MachinePluginSettings, PluginsSettings } =
    await import('../src/components/settings/plugin-inspector');
  const { AuthenticatedConvexContext } = await import('../src/hooks/use-authenticated-convex');
  const { toast, toastManager } = await import('../src/lib/toast');
  const { builtinClientCatalog, setBuiltinClientPluginEnabled } =
    await import('../src/plugins/builtins/catalog');
  const { WorkspaceClientPlugins, WorkspaceClientPluginsContext } =
    await import('../src/plugins/client-host-provider');
  const { WorkspacePluginReads } = await import('../src/plugins/workspace-client');
  const { createWorkspacePluginRegistry } =
    await import('../src/plugins/workspace-plugin-registry');
  const { SettingsStoryProviders } = await import('../src/stories/settings-story-shell');

  const workspace = 'ws-unified-single-machine';
  setBuiltinClientPluginEnabled(workspace, 'instabox', false);
  setBuiltinClientPluginEnabled(workspace, 'feedback-triage', false);
  mockedVisibleMachines.machines.set('m-local', { id: 'm-local', name: 'MacBook Pro' });

  const store = createStore();
  store.set(developerModeEnabledAtom, true);
  store.set(internalExtensionsBetaEnabledAtom, true);

  const owner = new WorkspaceClientPlugins(workspace, 'unified-single');
  const reads = new WorkspacePluginReads(workspace);
  const builtins = builtinClientCatalog(workspace, 'm-local', (entry) =>
    createWorkspacePluginRegistry(entry, reads, owner)
  );
  const instaboxManifest = {
    ...builtins.find((item) => item.pluginId === 'instabox')!.dev.manifest,
    machine: 'internal' as const,
  };
  const triageDaemonManifest = {
    ...FEEDBACK_TRIAGE_MANIFEST,
    machine: 'internal' as const,
  };

  const recordedOps: string[] = [];
  let savedApiKey: string | null = null;
  let instaboxInspection = {
    lifecycle: 'Disabled',
    phase: 'disabled' as 'disabled' | 'running',
    registrations: [] as readonly string[],
    diagnostics: [] as readonly string[],
    logs: [] as readonly string[],
    preferences: {} as Record<string, string | number | boolean>,
    configured: [] as readonly string[],
  };

  const makeInstaboxMachineEntry = () => ({
    workspaceId: workspace,
    machineId: 'm-local',
    sourceKey: 'machine:m-local' as const,
    pluginId: 'instabox',
    digest: '',
    enabled: instaboxInspection.phase === 'running',
    dev: {
      workspaceId: workspace,
      machineId: 'm-local',
      owner: true,
      manifest: instaboxManifest,
    },
    inspection: instaboxInspection,
    machinePort: {
      call: async (_method: string, descriptorId: string) =>
        descriptorId === 'templates'
          ? { configured: Boolean(savedApiKey), templates: [] }
          : { configured: Boolean(savedApiKey), sandbox: null },
    },
    setSecret: async (fieldKey: string, value: string) => {
      recordedOps.push(`secret:${fieldKey}:${value}`);
      if (fieldKey === 'apiKey') savedApiKey = value;
      instaboxInspection = {
        ...instaboxInspection,
        configured: value
          ? [...new Set([...instaboxInspection.configured, fieldKey])]
          : instaboxInspection.configured.filter((k) => k !== fieldKey),
      };
      return instaboxInspection;
    },
    control: async (action: string, changes?: Record<string, unknown>) => {
      recordedOps.push(`control:${action}`);
      if (action === 'enable') {
        if (!savedApiKey) throw new Error('Missing apiKey');
        instaboxInspection = {
          ...instaboxInspection,
          lifecycle: 'Running',
          phase: 'running',
          preferences: {
            ...instaboxInspection.preferences,
            ...(changes as Record<string, string | number | boolean>),
          },
        };
      } else if (action === 'disable') {
        instaboxInspection = {
          ...instaboxInspection,
          lifecycle: 'Disabled',
          phase: 'disabled',
        };
      }
      return instaboxInspection;
    },
    registry: () => ({}) as never,
  });

  const triageMachineEntry = {
    workspaceId: workspace,
    machineId: 'm-local',
    sourceKey: 'machine:m-local' as const,
    pluginId: 'feedback-triage',
    digest: '',
    enabled: false,
    dev: {
      workspaceId: workspace,
      machineId: 'm-local',
      owner: true,
      manifest: triageDaemonManifest,
    },
    inspection: {
      lifecycle: 'Disabled',
      phase: 'disabled' as const,
      registrations: [],
      diagnostics: [],
      logs: [],
      preferences: {},
      configured: [],
    },
    control: async () => ({
      lifecycle: 'Running',
      phase: 'running' as const,
      registrations: [],
      diagnostics: [],
      logs: [],
      preferences: {},
      configured: [],
    }),
    registry: () => ({}) as never,
  };

  owner.setOnlineMachines(['m-local']);
  await owner.update([...builtins, makeInstaboxMachineEntry() as never, triageMachineEntry as never]);
  reads.publish({
    machines: [
      {
        machine: { workspaceId: workspace, machineId: 'm-local' } as never,
        name: 'MacBook Pro',
        presence: 'online',
        agentConfigs: [],
      },
    ],
    plugins: [
      {
        pluginId: 'instabox',
        title: 'InstaBox sandboxes',
        version: '0.1.2',
        enabled: false,
        state: 'disabled',
        clientDigest: '',
        machine: { workspaceId: workspace, machineId: 'm-local' } as never,
      },
      {
        pluginId: 'feedback-triage',
        title: 'Feedback Triage',
        version: '0.1.0',
        enabled: false,
        state: 'disabled',
        clientDigest: '',
        machine: { workspaceId: workspace, machineId: 'm-local' } as never,
      },
    ],
  });

  const convexAuth = {
    authSessionId: 'unified-single-session',
    isAuthenticated: false,
    isLoading: false,
    isRecovering: false,
    confirmedUnauthenticated: false,
    claimAutomaticCommand: () => false,
    requestAuthRecovery: () => {},
  };

  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);

  const renderSettings = (node: import('react').ReactNode) =>
    root.render(
      <SettingsStoryProviders>
        <AuthenticatedConvexContext.Provider value={convexAuth}>
          <Provider store={store}>
            <Toast.Provider manager={toastManager}>
              <WorkspaceClientPluginsContext.Provider value={owner}>
                {node}
              </WorkspaceClientPluginsContext.Provider>
            </Toast.Provider>
          </Provider>
        </AuthenticatedConvexContext.Provider>
      </SettingsStoryProviders>
    );

  try {
    await act(async () => renderSettings(<PluginsSettings />));

    // 1. One unified card per two-half extension (no duplicate Machine Workflows cards).
    expect(container.querySelectorAll('[data-plugin-card="instabox"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-plugin-card="feedback-triage"]')).toHaveLength(1);
    expect(container.textContent).not.toContain('Machine Workflows');

    // 2. Toggling InstaBox ON enables workspace UI immediately, does NOT auto-enable the unconfigured daemon,
    //    and drills directly into the unified detail pane with the machine's apiKey onboarding form ready.
    await act(async () => {
      container.querySelector<HTMLElement>('[data-plugin-host-switch="instabox"]')?.click();
    });

    expect(owner.findInstallation('workspace', 'instabox')?.enabled).toBe(true);
    expect(recordedOps).toEqual([]);
    expect(container.querySelector('[data-plugin-detail-host-switch="instabox"]')).not.toBeNull();
    expect(container.querySelector('[data-plugin-machine-row="m-local"]')).not.toBeNull();
    expect(container.textContent).toContain('MacBook Pro');
    expect(container.textContent).not.toContain('under Machine Workflows');

    const apiKeyInput = container.querySelector<HTMLInputElement>('input[id="plugin-setup-apiKey"]');
    expect(apiKeyInput).not.toBeNull();

    // Complete onboarding inline: writes apiKey secret first, then enables the daemon on MacBook Pro.
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setValue.call(apiKeyInput, 'ibk_unified_secret');
      apiKeyInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const setupForm = apiKeyInput!.closest('form')!;
    await act(async () => {
      setupForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    expect(recordedOps).toEqual(['secret:apiKey:ibk_unified_secret', 'control:enable']);
    expect(
      container
        .querySelector<HTMLElement>('[data-plugin-machine-switch="m-local"]')
        ?.getAttribute('aria-checked')
    ).toBe('true');

    // 3. Return to catalog: card shows "1 machine active"; turning workspace OFF keeps daemon visible via warning pill.
    const backBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Back')
    )!;
    await act(async () => {
      backBtn.click();
    });

    const unifiedInstaboxCard = container.querySelector<HTMLElement>('[data-plugin-card="instabox"]')!;
    expect(
      unifiedInstaboxCard.querySelector('[data-plugin-machine-status="active"]')?.textContent
    ).toBe('1 machine active');

    await act(async () => {
      container.querySelector<HTMLElement>('[data-plugin-host-switch="instabox"]')?.click();
    });
    expect(owner.findInstallation('workspace', 'instabox')?.enabled).toBe(false);
    expect(instaboxInspection.phase).toBe('running');
    expect(
      container
        .querySelector('[data-plugin-card="instabox"] [data-plugin-machine-status="daemon-active"]')
        ?.textContent
    ).toBe('Daemon active on 1 machine');

    // 4. Deep-linking <PluginsSettings pluginId="feedback-triage" /> renders ONE unified detail pane.
    await act(async () => {
      await owner.setClientPluginEnabled('feedback-triage', true);
    });
    await act(async () => renderSettings(<PluginsSettings pluginId="feedback-triage" />));

    expect(
      container.querySelectorAll('[data-plugin-detail-host-switch="feedback-triage"]')
    ).toHaveLength(1);
    expect(container.querySelector('[data-plugin-machine-row="m-local"]')).not.toBeNull();
    expect(container.textContent).toContain(
      'Enable Feedback Triage on MacBook Pro above to configure dispatch and swipe actions.'
    );

    // 5. Per-machine MachinePluginSettings (`machineId` scoped) remains ungrouped and shows daemon rows.
    await act(async () => renderSettings(<MachinePluginSettings machineId="m-local" />));
    expect(container.querySelector('[data-plugin-card="instabox"]')).not.toBeNull();
    expect(container.querySelector('[data-plugin-card="feedback-triage"]')).not.toBeNull();
  } finally {
    act(() => toast.dismiss());
    mockedVisibleMachines.machines.delete('m-local');
    setBuiltinClientPluginEnabled(workspace, 'instabox', false);
    setBuiltinClientPluginEnabled(workspace, 'feedback-triage', false);
    await act(async () => root.unmount());
    container.remove();
    await owner.close();
  }
});

it('isolates per-machine daemon authorization across owned and shared non-owned machines in the unified detail pane', async () => {
  await import('../src/i18n');
  const { Provider, createStore } = await import('jotai');
  const { Toast } = await import('@lody/ui');
  const { FEEDBACK_TRIAGE_MANIFEST } = await import('@lody/shared/plugins/feedback-triage');
  const { developerModeEnabledAtom, internalExtensionsBetaEnabledAtom } =
    await import('../src/atoms/settings');
  const { PluginsSettings } = await import('../src/components/settings/plugin-inspector');
  const { AuthenticatedConvexContext } = await import('../src/hooks/use-authenticated-convex');
  const { toast, toastManager } = await import('../src/lib/toast');
  const { builtinClientCatalog, setBuiltinClientPluginEnabled } =
    await import('../src/plugins/builtins/catalog');
  const { WorkspaceClientPlugins, WorkspaceClientPluginsContext } =
    await import('../src/plugins/client-host-provider');
  const { WorkspacePluginReads } = await import('../src/plugins/workspace-client');
  const { createWorkspacePluginRegistry } =
    await import('../src/plugins/workspace-plugin-registry');
  const { SettingsStoryProviders } = await import('../src/stories/settings-story-shell');

  const workspace = 'ws-unified-mixed-ownership';
  setBuiltinClientPluginEnabled(workspace, 'feedback-triage', false);
  mockedVisibleMachines.machines.set('m-owned', { id: 'm-owned', name: 'Owned Mac' });
  mockedVisibleMachines.machines.set('m-shared', { id: 'm-shared', name: 'Shared Cloud' });

  const store = createStore();
  store.set(developerModeEnabledAtom, true);
  store.set(internalExtensionsBetaEnabledAtom, true);

  const owner = new WorkspaceClientPlugins(workspace, 'unified-mixed-auth');
  const reads = new WorkspacePluginReads(workspace);
  const builtins = builtinClientCatalog(workspace, 'm-owned', (entry) =>
    createWorkspacePluginRegistry(entry, reads, owner)
  );
  const triageDaemonManifest = {
    ...FEEDBACK_TRIAGE_MANIFEST,
    machine: 'internal' as const,
  };

  const machineActions: Array<{ machineId: string; action: string }> = [];
  let ownedPhase: 'disabled' | 'running' = 'disabled';

  const ownedMachineEntry = {
    workspaceId: workspace,
    machineId: 'm-owned',
    sourceKey: 'machine:m-owned' as const,
    pluginId: 'feedback-triage',
    digest: '',
    enabled: false,
    dev: {
      workspaceId: workspace,
      machineId: 'm-owned',
      owner: true,
      manifest: triageDaemonManifest,
    },
    inspection: {
      lifecycle: 'Disabled',
      phase: 'disabled' as const,
      registrations: [],
      diagnostics: [],
      logs: [],
      preferences: {},
      configured: [],
    },
    control: async (action: string) => {
      machineActions.push({ machineId: 'm-owned', action });
      ownedPhase = action === 'enable' ? 'running' : 'disabled';
      return {
        lifecycle: ownedPhase === 'running' ? 'Running' : 'Disabled',
        phase: ownedPhase,
        registrations: [],
        diagnostics: [],
        logs: [],
        preferences: {},
        configured: [],
      };
    },
    registry: () => ({}) as never,
  };

  const sharedMachineEntry = {
    workspaceId: workspace,
    machineId: 'm-shared',
    sourceKey: 'machine:m-shared' as const,
    pluginId: 'feedback-triage',
    digest: '',
    enabled: false,
    dev: {
      workspaceId: workspace,
      machineId: 'm-shared',
      owner: false,
      manifest: triageDaemonManifest,
    },
    inspection: {
      lifecycle: 'Disabled',
      phase: 'disabled' as const,
      registrations: [],
      diagnostics: [],
      logs: [],
      preferences: {},
      configured: [],
    },
    // Even if a transport callback existed, owner: false must gate canControlMachine to false.
    control: async (action: string) => {
      machineActions.push({ machineId: 'm-shared', action });
      throw new Error('Unowned machine must never be controlled');
    },
    registry: () => ({}) as never,
  };

  owner.setOnlineMachines(['m-owned', 'm-shared']);
  await owner.update([...builtins, ownedMachineEntry as never, sharedMachineEntry as never]);

  const convexAuth = {
    authSessionId: 'unified-mixed-session',
    isAuthenticated: false,
    isLoading: false,
    isRecovering: false,
    confirmedUnauthenticated: false,
    claimAutomaticCommand: () => false,
    requestAuthRecovery: () => {},
  };

  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);

  try {
    await act(async () =>
      root.render(
        <SettingsStoryProviders>
          <AuthenticatedConvexContext.Provider value={convexAuth}>
            <Provider store={store}>
              <Toast.Provider manager={toastManager}>
                <WorkspaceClientPluginsContext.Provider value={owner}>
                  <PluginsSettings />
                </WorkspaceClientPluginsContext.Provider>
              </Toast.Provider>
            </Provider>
          </AuthenticatedConvexContext.Provider>
        </SettingsStoryProviders>
      )
    );

    // 1. Single unified card for feedback-triage across 2 paired machines.
    expect(container.querySelectorAll('[data-plugin-card="feedback-triage"]')).toHaveLength(1);

    // 2. Toggling the card ON enables workspace UI and drills into the unified detail view without auto-enabling either machine.
    await act(async () => {
      container.querySelector<HTMLElement>('[data-plugin-host-switch="feedback-triage"]')?.click();
    });
    expect(owner.findInstallation('workspace', 'feedback-triage')?.enabled).toBe(true);
    expect(machineActions).toEqual([]);

    const ownedSwitch = container.querySelector<HTMLElement>(
      '[data-plugin-machine-switch="m-owned"]'
    )!;
    const sharedSwitch = container.querySelector<HTMLElement>(
      '[data-plugin-machine-switch="m-shared"]'
    )!;
    expect(ownedSwitch).not.toBeNull();
    expect(sharedSwitch).not.toBeNull();

    // 3. Shared non-owned machine switch is disabled (`!canControlMachine`), while Owned Mac switch is interactive.
    const isSharedDisabled =
      (sharedSwitch as HTMLButtonElement).disabled === true ||
      sharedSwitch.getAttribute('aria-disabled') === 'true' ||
      sharedSwitch.hasAttribute('data-disabled');
    expect(isSharedDisabled).toBe(true);

    await act(async () => {
      sharedSwitch.click();
    });
    expect(machineActions).toEqual([]);
    expect(sharedSwitch.getAttribute('aria-checked')).toBe('false');

    // 4. Toggling Owned Mac enables only Owned Mac while Shared Cloud remains disabled.
    await act(async () => {
      ownedSwitch.click();
    });
    expect(machineActions).toEqual([{ machineId: 'm-owned', action: 'enable' }]);
    expect(ownedSwitch.getAttribute('aria-checked')).toBe('true');
    expect(sharedSwitch.getAttribute('aria-checked')).toBe('false');
  } finally {
    act(() => toast.dismiss());
    mockedVisibleMachines.machines.delete('m-owned');
    mockedVisibleMachines.machines.delete('m-shared');
    setBuiltinClientPluginEnabled(workspace, 'feedback-triage', false);
    await act(async () => root.unmount());
    container.remove();
    await owner.close();
  }
});
