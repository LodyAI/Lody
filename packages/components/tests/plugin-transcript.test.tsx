// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { it, expect, vi } from 'vitest';
vi.mock('../src/hooks/use-visible-machine-metas', () => ({
  useVisibleMachineMetas: () => ({
    machines: new Map(),
    accessByMachineId: new Map(),
  }),
}));
import {
  createTranscriptSurfaces,
  TranscriptMarkdown,
  TranscriptTool,
} from '../src/plugins/transcript-surfaces';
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
  const source = JSON.stringify(['broken', 'workspace', 'v1']);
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
  const source = (key: string) => JSON.stringify(['example', key, 'v1']);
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

    // Toggle the host-level master Switch back ON, then open the detail dialog
    await act(async () => {
      hostSwitch?.click();
    });
    expect(inlineCard?.getAttribute('data-plugin-enabled')).toBe('true');

    const mainButton = inlineCard?.querySelector('button');
    await act(async () => {
      mainButton?.click();
    });

    const dialog = document.body.querySelector('[data-lody-dialog-content]');
    expect(dialog).not.toBeNull();
    expect(
      dialog?.querySelector('[data-plugin-detail-host-switch="inline-attachments"]')
    ).not.toBeNull();
    // Both the host switch AND the plugin's internal secondary switch are present
    expect(dialog?.textContent).toContain('Enabled in workspace');
    expect(dialog?.textContent).toContain('Enable inline attachments');

    // Close dialog and verify filter + search + Clear filter recovery
    const closeDialog = dialog?.querySelector<HTMLButtonElement>('button[aria-label="Close"]');
    await act(async () => {
      closeDialog?.click();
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

it('FeedbackTriageScreen dispatches customizable left/right/reply actions to Agent and rolls back on failure', async () => {
  const { FeedbackTriageScreen } =
    await import('../src/plugins/builtins/feedback-triage/triage-deck-screen');
  const { SettingsStoryProviders } = await import('../src/stories/settings-story-shell');
  const { DEFAULT_TRIAGE_SETTINGS, FEEDBACK_TRIAGE_DESCRIPTOR_IDS, FEEDBACK_TRIAGE_PLUGIN_ID } =
    await import('@lody/shared/plugins/feedback-triage');
  const { ClientHostProvider } = await import('@lody/plugin-sdk/client');

  const workspaceId = 'ws-triage-ui';
  const machineId = 'm-triage';
  const machineRef = { workspaceId, machineId } as import('@lody/plugin-sdk').MachineRef;
  const workspaceRef = { workspaceId } as import('@lody/plugin-sdk').WorkspaceRef;

  const settings = {
    ...DEFAULT_TRIAGE_SETTINGS,
    defaultRoleId: 'role-neo',
  };
  let cards = [
    {
      sourceKey: 'github:pr:lodyai/lody#5572',
      sourceKind: 'github_pr' as const,
      sourceId: '#5572',
      repo: 'LodyAI/Lody',
      url: 'https://github.com/LodyAI/Lody/pull/5572',
      author: 'contributor',
      labels: ['skills'],
      priority: 'p1' as const,
      title: 'Preload composer skill catalog',
      summary: 'Coalesces background skill catalog fetches.',
      background: 'Avoids blocking first `/` open.',
      nextSteps: '- Check cancellation on workspace switch',
      status: 'pending' as const,
      history: [],
      createdAt: 1_000,
      updatedAt: 1_000,
    },
    {
      sourceKey: 'lody:feedback:fb_77',
      sourceKind: 'lody_feedback' as const,
      sourceId: 'fb_77',
      labels: [],
      title: 'Sidebar unread indicator stays on attached chat',
      summary: 'Badge does not clear while viewing attached session.',
      background: 'Reported via `lody_feedback`.',
      nextSteps: '- Verify active session read receipt',
      status: 'pending' as const,
      history: [],
      createdAt: 900,
      updatedAt: 900,
    },
  ];

  const createdSessions: Array<{
    target: unknown;
    request: import('@lody/plugin-sdk').CreateSessionRequest;
  }> = [];
  const appliedMutations: unknown[] = [];
  const deckQueryInputs: unknown[] = [];
  let failNextSessionCreate = false;
  let settingsOpened = 0;

  const bindings = {
    PluginSecretField: () => null,
    PluginConfigForm: () => null,
    SidebarRow: () => null,
    SessionRow: () => null,
    useHostCapabilities: () => ({
      platform: 'desktop' as const,
      formFactor: 'wide' as const,
      containers: {
        sidebarViews: true,
        sessionPanels: true,
        screens: true,
        projectPages: true,
      },
    }),
    usePluginConfig: () => ({ values: {}, set: async () => {} }),
    useUnstableLodySnapshot: () => ({ status: 'loading' as const }),
    useLodyCommand: () => ({ pending: false, mutate: async () => undefined as never }),
    useLodyQuery: (_target: unknown, descriptor: { id: string }) => {
      if (descriptor.id === 'machines') {
        return {
          status: 'ready' as const,
          data: {
            items: [
              {
                machine: machineRef,
                name: 'Local Mac',
                presence: 'online' as const,
                agentConfigs: [],
              },
            ],
          },
          refresh: () => {},
        };
      }
      if (descriptor.id === 'plugins') {
        return {
          status: 'ready' as const,
          data: {
            items: [
              {
                pluginId: FEEDBACK_TRIAGE_PLUGIN_ID,
                title: 'Feedback Triage',
                version: '0.1.0',
                enabled: true,
                state: 'running' as const,
                machine: machineRef,
              },
            ],
          },
          refresh: () => {},
        };
      }
      if (descriptor.id === 'members') {
        return {
          status: 'ready' as const,
          data: { items: [{ userId: 'u-alex', displayName: 'Alex' }] },
          refresh: () => {},
        };
      }
      return { status: 'ready' as const, data: { items: [] }, refresh: () => {} };
    },
    useQuery: (_target: unknown, descriptor: { id: string }, input: unknown) => {
      if (descriptor.id === FEEDBACK_TRIAGE_DESCRIPTOR_IDS.getDeck) {
        deckQueryInputs.push(input);
        return {
          status: 'ready' as const,
          data: {
            cards,
            counts: {
              pending: cards.filter((c) => c.status === 'pending').length,
              skipped: 0,
              dispatched: 0,
              archived: 0,
              github_issue: 0,
              github_pr: 1,
              lody_feedback: 1,
              custom: 0,
            },
            settings,
          },
          refresh: () => {},
        };
      }
      return { status: 'loading' as const };
    },
    useMutation: (_target: unknown, descriptor: { id: string }) => ({
      pending: false,
      mutate: async (input: unknown) => {
        appliedMutations.push({ id: descriptor.id, input });
        if (descriptor.id === FEEDBACK_TRIAGE_DESCRIPTOR_IDS.applyCardAction) {
          const action = input as { sourceKey: string; kind: string };
          cards = cards.filter((c) => c.sourceKey !== action.sourceKey);
          return { card: { ...cards[0] } };
        }
        return { deleted: true };
      },
    }),
    useLody: () =>
      ({
        settings: { open: () => void settingsOpened++ },
        ui: {
          toast: () => {},
          confirm: async () => true,
          openExternalUrl: async () => true,
          copyToClipboard: async () => {},
        },
        sessions: {
          open: () => {},
          create: async (
            target: unknown,
            request: import('@lody/plugin-sdk').CreateSessionRequest
          ) => {
            if (failNextSessionCreate) {
              failNextSessionCreate = false;
              throw new Error('daemon offline');
            }
            createdSessions.push({ target, request });
            return {
              workspaceId,
              machineId,
              sessionId: `sess-${createdSessions.length}`,
            } as import('@lody/plugin-sdk').SessionRef;
          },
        },
      }) as unknown as import('@lody/plugin-sdk/client').LodyClient,
  };

  const { installGitHubTokenPort } = await import('../src/lib/github-token-port');
  const uninstallGitHubTokenPort = installGitHubTokenPort({
    getRepoToken: async () => ({ success: true, token: 'synthetic' }),
    getOperationToken: async () => ({ success: true, token: 'synthetic', tokenSource: 'app' }),
  });
  const githubRequests: unknown[] = [];
  let githubFails = true;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    githubRequests.push({ url, method: init.method, body: JSON.parse(String(init.body)) });
    if (githubFails) return new Response('server error', { status: 500 });
    const state = (JSON.parse(String(init.body)) as { state: string }).state;
    return Response.json({
      number: 5572,
      node_id: 'PR_synthetic',
      title: 'Preload composer skill catalog',
      state,
      html_url: 'https://github.com/LodyAI/Lody/pull/5572',
      base: { ref: 'main' },
      head: { ref: 'synthetic', sha: 'synthetic' },
      user: null,
      created_at: '2026-12-30T00:00:00Z',
      updated_at: '2026-12-30T00:00:00Z',
    });
  });

  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
    .IS_REACT_ACT_ENVIRONMENT;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => {
      root.render(
        <SettingsStoryProviders capabilities={['githubIntegration']}>
          <ClientHostProvider value={bindings as never}>
            <FeedbackTriageScreen workspace={workspaceRef} params={{}} />
          </ClientHostProvider>
        </SettingsStoryProviders>
      );
    });

    expect(container.textContent).toContain('Preload composer skill catalog');
    expect(container.textContent).toContain('Not planned');
    expect(container.textContent).toContain('Review it');
    // Without a source date the card still says when it was added.
    expect(container.querySelector('time')?.textContent).toMatch(/^Added \d+ years ago$/);

    // With no repository chosen, pulling feedback leads to settings instead of an Agent.
    await act(async () => {
      [...container.querySelectorAll('button')]
        .find((button) => button.textContent === 'Pull new feedback')!
        .click();
    });
    expect(settingsOpened).toBe(1);
    expect(createdSessions).toHaveLength(0);

    // Closing the pull request acts on GitHub at once; a refusal puts the card back.
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="triage-close-pr"]')!.click();
    });
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(container.textContent).toContain('Failed to close PR #5572');
    });
    expect(githubRequests).toEqual([
      {
        url: 'https://api.github.com/repos/LodyAI/Lody/pulls/5572',
        method: 'PATCH',
        body: { state: 'closed' },
      },
    ]);
    expect(appliedMutations).toHaveLength(0);
    expect(container.textContent).toContain('Preload composer skill catalog');

    // Once closed the card is archived, and the toast can take it back.
    githubFails = false;
    const everyCard = cards;
    const { toastManager } = await import('../src/lib/toast');
    const toasts = vi.spyOn(toastManager, 'add');
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="triage-close-pr"]')!.click();
    });
    await vi.waitFor(() => expect(toasts).toHaveBeenCalled());
    await act(async () => {});
    expect(appliedMutations).toEqual([
      expect.objectContaining({ input: expect.objectContaining({ kind: 'archive' }) }),
    ]);
    expect(container.textContent).not.toContain('Failed to close');
    const reopen = toasts.mock.calls[0]![0].actionProps!;
    toasts.mockRestore();
    expect(reopen.children).toBe('Reopen');
    await act(async () => {
      reopen.onClick!({} as never);
    });
    await vi.waitFor(() => expect(appliedMutations).toHaveLength(2));
    expect(githubRequests.at(-1)).toMatchObject({ body: { state: 'open' } });
    expect(appliedMutations[1]).toMatchObject({ input: { kind: 'restore' } });
    cards = everyCard;
    appliedMutations.length = 0;
    await act(async () => {});

    // Change deck sort order via the top-bar selector and verify getDeck receives sortBy.
    const sortTrigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="triage-sort-select"]'
    );
    expect(sortTrigger).not.toBeNull();
    await act(async () => {
      sortTrigger!.click();
    });
    const oldestOption = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (el) => el.textContent?.trim() === 'Oldest created'
    );
    expect(oldestOption).toBeDefined();
    await act(async () => {
      oldestOption!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
      oldestOption!.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, button: 0 }));
      oldestOption!.click();
    });
    expect(deckQueryInputs.at(-1)).toEqual(
      expect.objectContaining({ status: 'pending', sortBy: 'oldest' })
    );

    vi.useFakeTimers();

    // Trigger right action ("Review it") and advance past the fly-out timer.
    const rightBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="triage-right-action"]'
    );
    expect(rightBtn).not.toBeNull();
    await act(async () => {
      rightBtn!.click();
      await vi.advanceTimersByTimeAsync(250);
    });

    expect(createdSessions).toHaveLength(1);
    expect(createdSessions[0]!.request.roleId).toBe('role-neo');
    expect(createdSessions[0]!.request.pullRequestUrl).toBe(
      'https://github.com/LodyAI/Lody/pull/5572'
    );
    expect(createdSessions[0]!.request.prompt).toContain('Preload composer skill catalog');
    expect(appliedMutations[0]).toEqual(
      expect.objectContaining({
        id: FEEDBACK_TRIAGE_DESCRIPTOR_IDS.applyCardAction,
        input: expect.objectContaining({
          kind: 'dispatch',
          direction: 'right',
          actionLabel: 'Review it',
          sessionId: 'sess-1',
        }),
      })
    );

    // Second card is now active; failing custom reply rolls card back and preserves user input.
    expect(container.textContent).toContain('Sidebar unread indicator stays on attached chat');
    failNextSessionCreate = true;
    const replyInput = container.querySelector<HTMLInputElement>(
      '[data-testid="triage-custom-reply-input"]'
    );
    expect(replyInput).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(replyInput!, 'Check desktop + web tabs');
      replyInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const submitBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="triage-custom-reply-submit"]'
    );
    await act(async () => {
      submitBtn!.click();
      await Promise.resolve();
    });

    expect(container.textContent).toContain('daemon offline');
    expect(container.textContent).toContain('Sidebar unread indicator stays on attached chat');
    expect(replyInput!.value).toBe('Check desktop + web tabs');

    // Arrow keys that move between tabs are not decisions; the same key on the page is.
    const press = (target: EventTarget, key: string) =>
      act(async () => {
        target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
        await vi.advanceTimersByTimeAsync(0);
      });
    await press(container.querySelector('[role="tab"]')!, 'ArrowLeft');
    expect(createdSessions).toHaveLength(1);
    await press(document.body, 'ArrowLeft');
    expect(createdSessions).toHaveLength(2);
    expect(appliedMutations.at(-1)).toEqual(
      expect.objectContaining({
        input: expect.objectContaining({
          direction: 'left',
          actionLabel: 'Not planned',
          sourceKey: 'lody:feedback:fb_77',
        }),
      })
    );
    expect(container.querySelector('[data-testid="triage-active-card"]')).toBeNull();
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    uninstallGitHubTokenPort();
    await act(async () => root.unmount());
    container.remove();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
  }
});
