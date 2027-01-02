import { describe, expect, it } from 'vitest';
import { readPluginCatalog } from '../src/plugins/workspace-catalog';
import { routedPluginPort } from '../src/plugins/workspace-plugin-registry';
import { WorkspaceClientPlugins } from '../src/plugins/client-host-provider';
import { pluginManifestSchema } from '@lody/shared/plugins/manifest-schema';
import { PluginQueryRegistry } from '../src/plugins/query-registry';
const manifest = pluginManifestSchema.parse({
  id: 'test-example',
  sdk: '^1.0.0',
  title: 'Example',
  version: '1.0.0',
  client: 'client.js',
});
it('aborts subscribed reads on installation replacement and fences late results', async () => {
  const owner = new AbortController();
  const registry = new PluginQueryRegistry(owner.signal);
  let readSignal: AbortSignal | undefined;
  const handle = registry.query('status', 'machine', 'm', {}, async (signal) => {
    readSignal = signal;
    return 42;
  });
  handle.subscribe(() => {});
  await Promise.resolve();
  owner.abort();
  expect(readSignal?.aborted).toBe(true);
  await Promise.resolve();
  expect(handle.getSnapshot().status).toBe('loading');
});

it('safe-mode startup bypasses transfer and registration after the router replaces the query', async () => {
  const { vi } = await import('vitest');
  vi.resetModules();
  vi.stubGlobal('location', { search: '?safeMode=1' });
  try {
    const { ClientPluginHost } = await import('../src/plugins/client-host');
    const host = new ClientPluginHost();
    vi.stubGlobal('location', { search: '' });
    const key = { workspaceId: 'w', sourceKey: 'local' as const, pluginId: 'recovery-example' };
    await host.reconcile(key, {
      ...key,
      digest: '0'.repeat(64),
      registry: () => {
        throw Error('registered in safe mode');
      },
    });
  } finally {
    vi.unstubAllGlobals();
    vi.resetModules();
  }
});

it('delivers declared audio and revokes only the disabled installation’s playback URLs', async () => {
  const { createPluginAssets } = await import('../src/plugins/assets');
  const one = new AbortController();
  const two = new AbortController();
  const declared = ['assets/cue.mp3'];
  const files = () => Uint8Array.of(1, 2, 3);
  const a = createPluginAssets(declared, files, one.signal);
  const b = createPluginAssets(declared, files, two.signal);
  try {
    const first = a.url('./assets/cue.mp3');
    const second = b.url('assets/cue.mp3');
    expect(first).toBe(a.url('assets/cue.mp3'));
    expect(() => a.url('client.js')).toThrow('Undeclared');
    one.abort();
    await expect(fetch(first)).rejects.toThrow();
    const response = await fetch(second);
    expect(response.headers.get('content-type')).toBe('audio/mpeg');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(files());
  } finally {
    one.abort();
    two.abort();
  }
});

describe('machine catalog routing', () => {
  it('calls the target catalog generation rather than the primary machine and fences late replies', async () => {
    const owner = new WorkspaceClientPlugins('w', 'routing');
    const a = 'alpha' as import('@lody/shared').MachineId,
      b = 'beta' as typeof a;
    const m = { ...manifest, client: undefined, machine: 'machine.js', styles: ['styles.css'] };
    const bundles = { [a]: { digest: 'a'.repeat(64) }, [b]: { digest: 'b'.repeat(64) } };
    const dispatched = Promise.withResolvers<void>(),
      reply = Promise.withResolvers<void>();
    const request: import('../src/plugins/workspace-catalog').RequestPlugin = async (
      machine,
      req
    ) => {
      if (req.method === 'plugin/catalog')
        return {
          transport: 'encrypted',
          type: req.method,
          installations: [{ manifest: m, enabled: true, clientDigest: bundles[machine]!.digest }],
        };
      if (req.method !== 'plugin/query') throw Error('Unexpected call');
      expect(req.params.clientDigest).toBe(bundles[machine]!.digest);
      if (machine === b) {
        dispatched.resolve();
        await reply.promise;
      }
      return { transport: 'encrypted', type: req.method, data: machine };
    };
    try {
      const entries = (
        await Promise.all(
          [a, b].map((machineId) =>
            readPluginCatalog('w', { machineId, owner: true }, request, () => () => ({}) as never)
          )
        )
      ).flat();
      owner.setOnlineMachines([a, b]);
      for (const entry of entries)
        entry.definition = { kind: 'client-plugin', register: () => undefined };
      await owner.update(entries);
      const port = routedPluginPort('w', (id) => owner.resolveMachine(manifest.id, id));
      const call = (id: typeof a) =>
        port.call(
          'plugin/query',
          'where',
          { workspaceId: 'w', machineId: id } as import('@lody/plugin-sdk').MachineRef,
          null,
          new AbortController().signal
        );
      expect(await call(a)).toBe(a);
      const withAdditionalPermission = entries.map((i) =>
        i.dev.machineId === a
          ? {
              ...i,
              dev: {
                ...i.dev,
                manifest: { ...i.dev.manifest, permissions: ['sessions.approve' as const] },
              },
            }
          : i
      );
      await owner.update(withAdditionalPermission);
      expect(await call(a)).toBe(a);
      const pending = call(b);
      await dispatched.promise;
      owner.setOnlineMachines([a]);
      reply.resolve();
      await expect(pending).rejects.toMatchObject({ code: 'machine_offline' });
    } finally {
      await owner.close();
    }
  });
});

it('reads the current workspace catalog and fences a retained installation binding', async () => {
  const { WorkspacePluginReads } = await import('../src/plugins/workspace-client');
  const { lodyQueries } = await import('@lody/plugin-sdk');
  const store = new WorkspacePluginReads('w');
  const lease = new AbortController();
  const { read } = store.bindings(lease.signal);
  const workspace = { workspaceId: 'w' } as import('@lody/plugin-sdk').WorkspaceRef;
  store.publish({ projects: [], agentRoles: { synced: false, items: [] } });
  expect((await read(workspace, lodyQueries.agentRoles)).synced).toBe(false);
  store.publish({ projects: [], agentRoles: { synced: true, items: [] } });
  expect((await read(workspace, lodyQueries.agentRoles)).synced).toBe(true);
  lease.abort();
  await expect(read(workspace, lodyQueries.agentRoles)).rejects.toThrow();
});

it('delivers submitted, waiting and completed cues to sound-effects without replaying mounted history', async () => {
  const { default: sound } =
    await import('../../../scripts/fixtures/plugin-sdk/examples/sound-effects/client');
  const { messageSubmitted, PluginTurnTransitions } = await import('../src/plugins/session-events');
  const { clientPluginEvents } = await import('../src/plugins/client-events');
  const owner = new AbortController(),
    played: string[] = [];
  const Original = globalThis.Audio;
  const session = {
    id: 'session',
    machineId: 'machine',
  } as import('../src/plugins/session-events').SessionIdentity;
  const audioCue = Promise.withResolvers<void>();
  globalThis.Audio = class extends EventTarget {
    constructor(readonly src: string) {
      super();
    }
    async play() {
      played.push(this.src);
      if (played.length === 3) audioCue.resolve();
    }
    pause() {}
  } as unknown as typeof Audio;
  try {
    const events = clientPluginEvents.subscribe('w', owner.signal, audioCue.reject);
    sound.register({
      signal: owner.signal,
      events,
      assets: { url: (p: string) => p },
      config: { get: () => ({ pack: 'a', volume: 1, playOnSend: true }) },
    } as never);
    const transitions = new PluginTurnTransitions();
    const turn = {
      id: 't',
      role: 'assistant',
      timestamp: '2026-01-01T00:00:00Z',
      fileDiff: [],
    } as const;
    const historical = { ...turn, id: 'h', finished: true, fileDiff: [] };
    transitions.observe('w', session, [historical]);
    messageSubmitted('other', session);
    messageSubmitted('w', session);
    const waiting = {
      ...turn,
      fileDiff: [],
      items: [
        {
          type: 'tool_call' as const,
          toolCallId: 'tool',
          status: 'pending' as const,
          permissionRequest: { requestId: 'r', options: [] },
        },
      ],
    };
    transitions.observe('w', session, [historical, waiting]);
    transitions.observe('w', session, [historical, waiting]);
    transitions.observe('w', session, [historical, { ...waiting, finished: true }]);
    await audioCue.promise;
    expect(played).toEqual([
      './assets/a-send.mp3',
      './assets/a-question.mp3',
      './assets/a-complete.mp3',
    ]);
  } finally {
    owner.abort();
    globalThis.Audio = Original;
  }
});

it('keeps the precise child opener in focus-sidebar queries and scopes before paging', async () => {
  const { WorkspacePluginReads } = await import('../src/plugins/workspace-client');
  const { summarizeSession } = await import('../src/plugins/workspace-sessions');
  const { lodyQueries } = await import('@lody/plugin-sdk');
  const meta = (id: string, machineId: string, parentSessionId?: string) =>
    summarizeSession(
      'ws',
      {
        id,
        machineId,
        parentSessionId,
        userId: 'me',
        title: id,
        createdAt: '2026-01-01T00:00:00Z',
        status: { type: 'running' },
        cliType: 'builtin',
        agentType: 'sorbet',
      } as import('@lody/shared').SessionMeta,
      'me',
      true
    );
  const root = meta('root', 'a'),
    tab = meta('tab', 'a', 'root'),
    child = { ...meta('child', 'a'), openedBySessionId: 'tab', openedByRootSessionId: 'root' },
    other = meta('elsewhere', 'b');
  const store = new WorkspacePluginReads('ws');
  store.publish({
    projects: [],
    agentRoles: { items: [], synced: true },
    sessions: [other, child, root, tab],
  });
  const { read } = store.bindings(new AbortController().signal, 'focus');
  const machine = { workspaceId: 'ws', machineId: 'a' } as import('@lody/plugin-sdk').MachineRef;
  const made = summarizeSession(
    'ws',
    {
      id: 'made',
      machineId: 'a',
      createdAt: '2026-01-02T00:00:00Z',
      createdByPluginId: 'focus',
      businessKey: 'task',
    } as import('@lody/shared').SessionMeta,
    'me',
    true
  );
  const pluginStore = new WorkspacePluginReads('ws');
  pluginStore.publish({
    projects: [],
    agentRoles: { items: [], synced: true },
    sessions: [made, root],
  });
  const provenance = { businessKey: 'task', createdByPlugin: true };
  expect(
    (
      await pluginStore
        .bindings(new AbortController().signal, 'focus')
        .read(machine, lodyQueries.sessions, provenance)
    ).items.map((s) => s.session.sessionId)
  ).toEqual(['made']);
  expect(
    (
      await pluginStore
        .bindings(new AbortController().signal, 'other')
        .read(machine, lodyQueries.sessions, provenance)
    ).items
  ).toEqual([]);
  const filter = {
    rootSessionId: 'root',
    createdByMe: true,
    status: 'busy',
    archived: false,
    limit: 2,
  } as const;
  const first = await read(machine, lodyQueries.sessions, filter);
  expect(first.items.map((s) => s.session.sessionId)).toEqual(['child', 'root']);
  expect(first.items[0]?.openedBySessionId).toBe('tab');
  expect(
    (await read(machine, lodyQueries.sessions, { ...filter, cursor: first.nextCursor })).items.map(
      (s) => s.session.sessionId
    )
  ).toEqual(['tab']);
});

it('appends plugin text and files to the same draft the session composer hydrates', async () => {
  const {
    appendUnmountedSessionDraft,
    hydrateSessionDraft,
    getSessionFileDrafts,
    sessionDraftsCache,
  } = await import('../src/lib/session-composer-drafts');
  const sessionId = 'plugin-offscreen-draft' as import('@lody/shared').SessionId;
  sessionDraftsCache.set(sessionId, 'Unsent: ');
  appendUnmountedSessionDraft('workspace', sessionId, { kind: 'text', text: 'context' });
  appendUnmountedSessionDraft('workspace', sessionId, {
    kind: 'attachment',
    snapshot: { title: 'issue', markdown: 'issue details' },
  });
  hydrateSessionDraft('workspace', sessionId);
  expect(sessionDraftsCache.get(sessionId)).toBe('Unsent: context');
  const files = getSessionFileDrafts(sessionId);
  expect(files[0]?.file.name).toBe('issue.md');
  expect(await files[0]?.file.text()).toBe('issue details');
});

it('hands navigation identity to the next admitted registry but fences failed replacement, revoked trust and disable', async () => {
  const { ClientPluginHost } = await import('../src/plugins/client-host');
  const { shellIdentity } = await import('../src/plugins/shell-generation');
  const host = new ClientPluginHost();
  const key = { workspaceId: 'w', sourceKey: 'local' as const, pluginId: manifest.id };
  let latest!: AbortSignal;
  async function replace(revision: number, admissionKey: string, fail = false) {
    const digest = String(revision);
    await host.reconcile(key, {
      ...key,
      digest,
      admissionKey,
      registry: (_files, signal) => {
        latest = shellIdentity(signal, 'view:tree');
        if (fail) throw Error('registration failed');
        return {} as never;
      },
    });
    return latest;
  }
  const old = await replace(1, 'lease A');
  expect(await replace(2, 'lease A')).toBe(old);
  const renewed = await replace(2, 'lease B');
  expect(old.aborted).toBe(true);
  expect(renewed).not.toBe(old);
  await expect(replace(3, 'lease B', true)).rejects.toThrow('registration failed');
  expect(renewed.aborted).toBe(true);
  const recovered = await replace(4, 'lease B');
  const disabling = host.reconcile(key, null);
  expect(recovered.aborted).toBe(true);
  await disabling;
  expect(await replace(4, 'lease B')).not.toBe(recovered);
  await host.reconcile(key, null);
});

it('resolves a bounded raw Loro transcript from the authorized workspace and releases it', async () => {
  const { workspaceSnapshotSource } = await import('../src/plugins/workspace-snapshot-source');
  const { snapshotBindings } = await import('../src/plugins/raw-snapshots');
  const { createLoroSessionData } = await import('@lody/shared/session-data');
  const { buildFixtureHistory, buildSessionDoc, FIXTURE_SESSION_ID } =
    await import('./conversation-view-fixtures');
  const data = createLoroSessionData({
    sessionId: FIXTURE_SESSION_ID,
    doc: buildSessionDoc(buildFixtureHistory(8)),
  });
  let leased = 0;
  const runtime = {
    workspaceId: 'w',
    async acquireSessionStore() {
      leased++;
      return { sessionData: data, history: { subscribe: () => () => {} } };
    },
    releaseSessionStoreRef() {
      leased--;
    },
  };
  const session = {
    id: FIXTURE_SESSION_ID,
    machineId: 'm',
    createdByPluginId: 'mine',
    businessKey: 'owned',
  };
  const src = workspaceSnapshotSource(
    runtime as never,
    'actor',
    [session as never],
    [],
    new Map(),
    [],
    []
  );
  const port = snapshotBindings(
    'w',
    'mine',
    new AbortController().signal,
    () => src,
    () => () => {}
  );
  const ref = {
    workspaceId: 'w',
    machineId: 'm',
    sessionId: FIXTURE_SESSION_ID,
  } as import('@lody/plugin-sdk').SessionRef;
  try {
    const snapshot = await port.unstable.readSnapshot({
      kind: 'session-transcript',
      session: ref,
      turnIds: ['a-2'],
    });
    expect(snapshot.doc.turns).toMatchObject([{ id: 'a-2', userTurnId: 'u-2' }]);
    expect(Object.isFrozen(snapshot.doc.turns)).toBe(true);
    expect(
      (await port.unstable.readSnapshot({ kind: 'session-meta', session: ref })).doc.businessKey
    ).toBe('owned');
    await expect(
      port.unstable.readSnapshot({
        kind: 'session-transcript',
        session: { ...ref, machineId: 'foreign' },
      })
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(leased).toBe(0);
  } finally {
    data.dispose();
  }
});

it('keeps the Session reader leased until a plugin subagent lookup finishes', async () => {
  const { readPluginHistory } = await import('../src/plugins/workspace-history');
  const started = Promise.withResolvers<void>();
  const count = Promise.withResolvers<number>();
  let leased = false;
  const runtime = {
    async acquireSessionStore() {
      leased = true;
      return {
        sessionData: {
          history: {
            count() {
              started.resolve();
              return count.promise;
            },
            async readDirectory() {
              if (!leased) throw Error('Reader closed');
              return [];
            },
          },
        },
      };
    },
    releaseSessionStoreRef() {
      leased = false;
    },
  };
  const lookup = readPluginHistory(
    runtime as never,
    { session: { sessionId: 'parent' } } as never,
    'subagentRun',
    { runId: 'absent' },
    new AbortController().signal
  );
  await started.promise;
  count.resolve(1);
  await expect(lookup).resolves.toBeNull();
  expect(leased).toBe(false);
});
it('refreshes cached queries when the machine reports an invalidation without re-evaluating the module', async () => {
  const { ClientPluginHost } = await import('../src/plugins/client-host');
  const host = new ClientPluginHost();
  const key = { workspaceId: 'w', sourceKey: 'local' as const, pluginId: manifest.id };
  const digest = 'product-build';
  let mounts = 0,
    queries!: import('../src/plugins/query-registry').PluginQueryRegistry;
  const install = (invalidations: number) => ({
    ...key,
    digest,
    invalidations,
    registry: (_f: unknown, _s: AbortSignal, q: typeof queries) => {
      mounts++;
      queries = q;
      return {} as never;
    },
  });
  await host.reconcile(key, install(0));
  const pending: Array<PromiseWithResolvers<number>> = [];
  const handle = queries.query('status', 'machine', 'm', {}, () => {
    const d = Promise.withResolvers<number>();
    pending.push(d);
    return d.promise;
  });
  handle.subscribe(() => {});
  await Promise.resolve();
  await Promise.resolve();
  const first = pending[0];
  if (!first) throw Error('query did not start');
  first.resolve(1);
  await Promise.resolve();
  await Promise.resolve();
  expect(handle.getSnapshot()).toMatchObject({ status: 'ready', data: 1 });
  await host.reconcile(key, install(1));
  expect(handle.getSnapshot()).toMatchObject({ status: 'ready', data: 1 });
  await Promise.resolve();
  await Promise.resolve();
  const second = pending[1];
  if (!second) throw Error('invalidation did not refetch');
  second.resolve(2);
  await Promise.resolve();
  await Promise.resolve();
  expect(handle.getSnapshot()).toMatchObject({ status: 'ready', data: 2 });
  expect(mounts).toBe(1);
  await host.reconcile(key, null);
});

it('preserves ready data during remount revalidation and invalidateAll, and shows loading when retrying without ready data', async () => {
  const owner = new AbortController();
  const registry = new PluginQueryRegistry(owner.signal);
  const pending: Array<PromiseWithResolvers<string>> = [];
  let fetchStarted = Promise.withResolvers<void>();
  const handle = registry.query('status', 'machine', 'm', {}, () => {
    const d = Promise.withResolvers<string>();
    pending.push(d);
    fetchStarted.resolve();
    return d.promise;
  });

  let nextChange = Promise.withResolvers<void>();
  const onChange = () => {
    nextChange.resolve();
    nextChange = Promise.withResolvers<void>();
  };

  // Initial mount starts loading until the first value resolves.
  const unsubscribe1 = handle.subscribe(onChange);
  expect(handle.getSnapshot().status).toBe('loading');
  await fetchStarted.promise;
  fetchStarted = Promise.withResolvers<void>();
  const settled1 = nextChange.promise;
  pending[0]!.resolve('v1');
  await settled1;
  expect(handle.getSnapshot()).toMatchObject({ status: 'ready', data: 'v1' });

  // Unmount and remount preserves ready data while revalidating in the background.
  unsubscribe1();
  const unsubscribe2 = handle.subscribe(onChange);
  expect(handle.getSnapshot()).toMatchObject({ status: 'ready', data: 'v1' });
  await fetchStarted.promise;
  fetchStarted = Promise.withResolvers<void>();
  const settled2 = nextChange.promise;
  pending[1]!.resolve('v2');
  await settled2;
  expect(handle.getSnapshot()).toMatchObject({ status: 'ready', data: 'v2' });

  // invalidateAll keeps ready data until the replacement response lands.
  registry.invalidateAll();
  expect(handle.getSnapshot()).toMatchObject({ status: 'ready', data: 'v2' });
  await fetchStarted.promise;
  fetchStarted = Promise.withResolvers<void>();
  const settled3 = nextChange.promise;
  pending[2]!.reject(new Error('network blip'));
  await settled3;
  expect(handle.getSnapshot().status).toBe('error');

  // Once no ready value is present, revalidation transitions back to loading.
  registry.invalidateAll();
  expect(handle.getSnapshot().status).toBe('loading');
  await fetchStarted.promise;
  const settled4 = nextChange.promise;
  pending[3]!.resolve('v3');
  await settled4;
  expect(handle.getSnapshot()).toMatchObject({ status: 'ready', data: 'v3' });

  unsubscribe2();
  owner.abort();
});

it('serializes competing preference CAS across plugin instances and fences a retired installation', async () => {
  await import('fake-indexeddb/auto');
  const { clientStorage } = await import('../src/plugins/client-storage');
  const life = new AbortController();
  const a = clientStorage('workspace-a', 'plugin', life.signal),
    b = clientStorage('workspace-a', 'plugin', life.signal);
  expect(
    (await Promise.all([a.update('key', undefined, 1), b.update('key', undefined, 2)])).sort()
  ).toEqual([false, true]);
  expect(await a.get('key')).toBe(await b.get('key'));
  expect(await clientStorage('workspace-b', 'plugin', life.signal).get('key')).toBeUndefined();
  life.abort();
  await expect(a.delete('key')).rejects.toThrow();
});
it('discards a pending beforeSend result after the draft changes or its installation unloads', async () => {
  const { prepareComposerText, registerComposerTransform } =
    await import('../src/plugins/composer-before-send');
  for (const unload of [false, true]) {
    const life = new AbortController(),
      entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<string>();
    let current = true;
    try {
      registerComposerTransform('workspace', life.signal, () => {
        entered.resolve();
        return release.promise;
      });
      const send = prepareComposerText(
        'workspace',
        'first',
        new AbortController().signal,
        () => current,
        () => {
          throw Error('Unexpected confirmation');
        }
      );
      await entered.promise;
      if (unload) {
        life.abort();
        await expect(send).rejects.toMatchObject({ name: 'AbortError' });
      } else {
        current = false;
        release.resolve('late change');
        expect(await send).toBeUndefined();
      }
    } finally {
      release.resolve('cleanup');
      life.abort();
    }
  }
});

it('registers compiled definitions without reading distributed code and cleans up on disable', async () => {
  const { ClientPluginHost } = await import('../src/plugins/client-host');
  const host = new ClientPluginHost();
  const key = { workspaceId: 'w', sourceKey: 'local' as const, pluginId: 'builtin' };
  let active = false;
  let lifetime: AbortSignal | undefined;
  await host.reconcile(key, {
    ...key,
    digest: 'product-build',
    definition: {
      kind: 'client-plugin',
      register: () => {
        active = true;
        return () => {
          active = false;
        };
      },
    },
    registry: (_files, signal) => {
      lifetime = signal;
      return {} as never;
    },
  });
  expect(active).toBe(true);
  await host.reconcile(key, null);
  expect(active).toBe(false);
  expect(lifetime?.aborted).toBe(true);
});

it('retains failed cleanup for retry while independently closing sibling extensions', async () => {
  const { ClientPluginHost } = await import('../src/plugins/client-host');
  const host = new ClientPluginHost();
  const active = new Set<string>();
  let fail = true;
  for (const pluginId of ['failing', 'sibling']) {
    const key = { workspaceId: 'w', sourceKey: 'workspace' as const, pluginId };
    await host.reconcile(key, {
      ...key,
      digest: 'product',
      registry: () => ({}) as never,
      definition: {
        kind: 'client-plugin',
        register: () => {
          active.add(pluginId);
          return () => {
            if (pluginId === 'failing' && fail) throw Error('Release unavailable');
            active.delete(pluginId);
          };
        },
      },
    });
  }
  await expect(host.close()).rejects.toThrow('Extension cleanup failed');
  expect([...active]).toEqual(['failing']);
  fail = false;
  await host.close();
  expect(active.size).toBe(0);
});

it('retains machine-only workflow contributions without executing a client registry', async () => {
  const owner = new WorkspaceClientPlugins('w', 'account');
  const entry: import('../src/plugins/client-host-provider').ClientCatalogInstallation = {
    workspaceId: 'w',
    machineId: 'm',
    sourceKey: 'machine:m',
    pluginId: 'sorbet',
    digest: '',
    enabled: false,
    dev: {
      workspaceId: 'w',
      machineId: 'm',
      owner: true,
      devMode: false,
      manifest: { id: 'sorbet', title: 'Sorbet', version: '1.0.0' },
    },
    workflowPrompts: { reviewer: 'Review the requested change.' },
    registry: () => {
      throw Error('Machine metadata cannot register client code');
    },
  };
  owner.setOnlineMachines(['m']);
  await owner.update([entry]);
  expect(owner.installations()).toEqual([entry]);
  expect(() => owner.resolveMachine('sorbet', 'm')).toThrow();
  const enabled = { ...entry, enabled: true };
  await owner.update([enabled]);
  expect(owner.resolveMachine('sorbet', 'm').workflowPrompts?.reviewer).toBe(
    'Review the requested change.'
  );
  await owner.close();
  expect(owner.installations()).toEqual([]);
});

it('routes machine calls to the installation that owns the machine over a workspace one naming it', async () => {
  const owner = new WorkspaceClientPlugins('w', 'routing');
  const calls: string[] = [];
  const base = {
    workspaceId: 'w',
    machineId: 'm',
    pluginId: 'instabox',
    dev: {
      workspaceId: 'w',
      machineId: 'm',
      owner: true,
      manifest: { id: 'instabox', title: 'InstaBox sandboxes', version: '0.1.0' },
    },
    registry: () => ({}) as never,
  };
  const workspaceHalf = {
    ...base,
    sourceKey: 'workspace' as const,
    digest: 'builtin:instabox:1',
    enabled: true,
  };
  const machineHalf = {
    ...base,
    sourceKey: 'machine:m' as const,
    digest: '',
    enabled: true,
    machinePort: {
      call: async (_method: string, descriptorId: string) => {
        calls.push(descriptorId);
        return {};
      },
    } as never,
  };
  owner.setOnlineMachines(['m']);
  try {
    await owner.update([workspaceHalf, machineHalf]);
    const resolvedMachine = owner.resolveMachine('instabox', 'm');
    expect(Object.isFrozen(resolvedMachine)).toBe(true);
    expect(resolvedMachine).not.toBe(machineHalf);
    expect(resolvedMachine).toEqual(machineHalf);
    expect(resolvedMachine.ports.machineCall).toBe(machineHalf.machinePort);
    const port = routedPluginPort('w', (id) => owner.resolveMachine('instabox', id));
    await port.call(
      'plugin/query',
      'status',
      { workspaceId: 'w', machineId: 'm' },
      {},
      new AbortController().signal
    );
    expect(calls).toEqual(['status']);

    // Without a machine installation, a workspace installation that merely names
    // the same machine must never be returned for machine calls or configuration.
    await owner.update([workspaceHalf]);
    expect(() => owner.resolveMachine('instabox', 'm')).toThrow(/Extension unavailable on machine/);
    expect(() => owner.resolveMachine('instabox', 'm', { allowDisabled: true })).toThrow(
      /Extension unavailable on machine/
    );

    // A disabled machine installation rejects runtime calls, but config resolution
    // still reaches it while the machine is online (and rejects when offline).
    const disabledMachineHalf = { ...machineHalf, enabled: false };
    await owner.update([workspaceHalf, disabledMachineHalf]);
    expect(() => owner.resolveMachine('instabox', 'm')).toThrow(/Extension unavailable on machine/);
    expect(owner.resolveMachine('instabox', 'm', { allowDisabled: true })).toEqual(
      disabledMachineHalf
    );
    owner.setOnlineMachines([]);
    expect(() => owner.resolveMachine('instabox', 'm', { allowDisabled: true })).toThrow(
      /Machine offline/
    );

    // An online machine whose plugin host is only reachable locally surfaces
    // local_only instead of generic not_found when no machine catalog is present.
    owner.setOnlineMachines(['m']);
    owner.setLocalOnlyMachines(['m']);
    await owner.update([workspaceHalf]);
    try {
      owner.resolveMachine('instabox', 'm', { allowDisabled: true });
      throw Error('Expected local_only error');
    } catch (error) {
      expect(error).toMatchObject({ code: 'local_only' });
    }
  } finally {
    await owner.close();
  }
});

it('routes to the requested machine and prefers a usable compiled client over machine metadata', async () => {
  type Entry = import('../src/plugins/client-host-provider').ClientCatalogInstallation;
  const owner = new WorkspaceClientPlugins('w', 'routes');
  const machine = (id: string, enabled = true): Entry => ({
    workspaceId: 'w',
    sourceKey: `machine:${id}`,
    machineId: id,
    pluginId: 'internal',
    digest: 'product',
    enabled,
    dev: {
      workspaceId: 'w',
      machineId: id,
      owner: true,
      manifest: { id: 'internal', title: 'Internal', version: '1.0.0' },
    },
    registry: () => ({}) as never,
  });
  const offline = machine('offline'),
    disabled = machine('disabled', false),
    online = machine('online');
  owner.setOnlineMachines(['disabled', 'online']);
  try {
    await owner.update([offline, disabled, online]);
    expect(owner.routeInstallation('internal')).toEqual(online);
    expect(owner.routeInstallation('internal', 'offline')).toEqual(offline);
    expect(owner.routeInstallation('internal', 'disabled')).toEqual(disabled);
    expect(owner.routeInstallation('internal', 'online')).toEqual(online);
    expect(owner.routeInstallation('internal', 'missing')).toBeUndefined();
    const compiled: Entry = {
      ...machine('workspace'),
      sourceKey: 'workspace',
      definition: { kind: 'client-plugin', register: () => undefined },
    };
    await owner.update([offline, online, compiled]);
    expect(owner.routeInstallation('internal')).toEqual(compiled);
    expect(owner.routeInstallation('internal', 'online')).toEqual(compiled);
    expect(owner.routeInstallation('internal', 'missing')).toEqual(compiled);
    expect(owner.routeInstallation('other', 'online')).toBeUndefined();
    const unavailable = { ...compiled, enabled: false };
    await owner.update([offline, unavailable]);
    expect(owner.routeInstallation('internal')).toEqual(unavailable);
    expect(owner.routeInstallation('internal', 'missing')).toEqual(unavailable);
  } finally {
    await owner.close();
  }
});

it('registers inline-attachments policy from workspace config and tears down cleanly on AbortSignal', async () => {
  const {
    builtinClientCatalog,
    resetBuiltinClientPluginConfigCache,
    setBuiltinClientPluginEnabled,
  } = await import('../src/plugins/builtins/catalog');
  const { WorkspaceClientPlugins: FreshWorkspaceClientPlugins } =
    await import('../src/plugins/client-host-provider');
  const { getComposerInlineAttachmentsPolicy } =
    await import('../src/plugins/composer-contributions');
  const { createWorkspacePluginRegistry } =
    await import('../src/plugins/workspace-plugin-registry');
  const { WorkspacePluginReads } = await import('../src/plugins/workspace-client');

  const workspace = 'ws-inline-attachments-test';
  const otherWorkspace = 'ws-inline-attachments-other';
  resetBuiltinClientPluginConfigCache();
  expect(getComposerInlineAttachmentsPolicy(workspace)).toBeNull();

  const owner = new FreshWorkspaceClientPlugins(workspace, 'inline-policy');
  const otherOwner = new FreshWorkspaceClientPlugins(otherWorkspace, 'inline-policy-other');
  const reads = new WorkspacePluginReads(workspace);
  const otherReads = new WorkspacePluginReads(otherWorkspace);
  try {
    setBuiltinClientPluginEnabled(workspace, 'inline-attachments', true);
    setBuiltinClientPluginEnabled(otherWorkspace, 'inline-attachments', true);
    const entries = builtinClientCatalog(workspace, 'm', (entry) =>
      createWorkspacePluginRegistry(entry, reads, owner)
    );
    const otherEntries = builtinClientCatalog(otherWorkspace, 'm', (entry) =>
      createWorkspacePluginRegistry(entry, otherReads, otherOwner)
    );
    await owner.update(entries);
    await otherOwner.update(otherEntries);

    expect(getComposerInlineAttachmentsPolicy(workspace)).toEqual({
      enabled: true,
      autoInsert: 'all',
      chipDetail: 'smart',
      atMenuMode: 'top-flat',
    });

    const inlineEntry = owner
      .installations()
      .find((entry) => entry.pluginId === 'inline-attachments')!;
    expect(inlineEntry.configureClient).toBeTypeOf('function');
    await inlineEntry.configureClient!({
      autoInsert: 'paste-and-drop',
      chipDetail: 'full',
      atMenuMode: 'category-only',
    });
    expect(getComposerInlineAttachmentsPolicy(workspace)).toEqual({
      enabled: true,
      autoInsert: 'paste-and-drop',
      chipDetail: 'full',
      atMenuMode: 'category-only',
    });
    // Sibling workspace stays isolated on its own defaults.
    expect(getComposerInlineAttachmentsPolicy(otherWorkspace)).toEqual({
      enabled: true,
      autoInsert: 'all',
      chipDetail: 'smart',
      atMenuMode: 'top-flat',
    });

    await owner.close();
    expect(getComposerInlineAttachmentsPolicy(workspace)).toBeNull();
  } finally {
    setBuiltinClientPluginEnabled(workspace, 'inline-attachments', false);
    setBuiltinClientPluginEnabled(otherWorkspace, 'inline-attachments', false);
    resetBuiltinClientPluginConfigCache();
    await owner.close();
    await otherOwner.close();
  }
});

it('toggles built-in client plugins via single host switch and preserves workspace configureClient overrides across disable/enable', async () => {
  const { WorkspaceClientPlugins: FreshWorkspaceClientPlugins } =
    await import('../src/plugins/client-host-provider');
  const {
    builtinClientCatalog,
    isBuiltinClientPluginEnabled,
    resetBuiltinClientPluginConfigCache,
    setBuiltinClientPluginEnabled,
  } = await import('../src/plugins/builtins/catalog');
  const { getComposerInlineAttachmentsPolicy } =
    await import('../src/plugins/composer-contributions');
  const { createWorkspacePluginRegistry } =
    await import('../src/plugins/workspace-plugin-registry');
  const { WorkspacePluginReads } = await import('../src/plugins/workspace-client');

  const workspace = 'ws-host-toggle-test';
  resetBuiltinClientPluginConfigCache();
  const owner = new FreshWorkspaceClientPlugins(workspace, 'host-toggle');
  const reads = new WorkspacePluginReads(workspace);
  try {
    // By default, official built-ins (worktrees, aqua) start enabled, while personal
    // experimental inline-attachments stays opt-in (disabled) until explicitly turned on.
    expect(isBuiltinClientPluginEnabled(workspace, 'worktrees')).toBe(true);
    expect(isBuiltinClientPluginEnabled(workspace, 'aqua')).toBe(true);
    expect(isBuiltinClientPluginEnabled(workspace, 'inline-attachments')).toBe(false);
    expect(isBuiltinClientPluginEnabled(workspace, 'pulse')).toBe(false);

    const entries = builtinClientCatalog(workspace, 'm', (entry) =>
      createWorkspacePluginRegistry(entry, reads, owner)
    );
    await owner.update(entries);
    expect(getComposerInlineAttachmentsPolicy(workspace)).toBeNull();

    // Turning ON the host switch opts the workspace into inline-attachments.
    await owner.setClientPluginEnabled('inline-attachments', true);
    expect(isBuiltinClientPluginEnabled(workspace, 'inline-attachments')).toBe(true);
    expect(getComposerInlineAttachmentsPolicy(workspace)?.enabled).toBe(true);

    const inlineEntry = owner
      .installations()
      .find((entry) => entry.pluginId === 'inline-attachments')!;
    await inlineEntry.configureClient!({ autoInsert: 'manual', chipDetail: 'minimal' });
    expect(getComposerInlineAttachmentsPolicy(workspace)).toMatchObject({
      enabled: true,
      autoInsert: 'manual',
      chipDetail: 'minimal',
    });

    // Turning OFF the host switch unloads the plugin via AbortSignal while preserving workspace preferences.
    await owner.setClientPluginEnabled('inline-attachments', false);
    expect(isBuiltinClientPluginEnabled(workspace, 'inline-attachments')).toBe(false);
    expect(getComposerInlineAttachmentsPolicy(workspace)).toBeNull();

    // Turning ON the host switch again re-registers the plugin and restores its saved workspace policy.
    await owner.setClientPluginEnabled('inline-attachments', true);
    expect(isBuiltinClientPluginEnabled(workspace, 'inline-attachments')).toBe(true);
    expect(getComposerInlineAttachmentsPolicy(workspace)).toMatchObject({
      enabled: true,
      autoInsert: 'manual',
      chipDetail: 'minimal',
    });
  } finally {
    setBuiltinClientPluginEnabled(workspace, 'inline-attachments', false);
    resetBuiltinClientPluginConfigCache();
    await owner.close();
  }
});

it('allows bundled internal extensions without a clientDigest to reserve sessions', async () => {
  const m = 'm-builtin' as import('@lody/shared').MachineId;
  const requests: unknown[] = [];
  const request: import('../src/plugins/workspace-catalog').RequestPlugin = async (
    _machine,
    req
  ) => {
    requests.push(req);
    if (req.method === 'plugin/catalog') {
      return {
        transport: 'local',
        type: 'plugin/catalog',
        installations: [
          {
            source: { kind: 'builtin' },
            manifest: {
              id: 'feedback-triage',
              version: '0.1.0',
              title: 'Feedback Triage',
              permissions: ['sessions.write'],
              machine: 'internal',
            },
            enabled: true,
          },
        ],
      };
    }
    if (req.method === 'plugin/session-create') {
      return {
        transport: 'local',
        type: 'plugin/session-create',
        sessionId: '00000000-0000-4000-8000-000000000001',
        userId: 'user-1',
        createdAt: '2026-12-30T00:00:00.000Z',
        archived: false,
        cliType: 'builtin',
        agentType: 'codex',
      };
    }
    throw new Error(`Unexpected method: ${req.method}`);
  };

  const entries = await readPluginCatalog(
    'ws-builtin-create',
    { machineId: m, owner: true },
    request,
    () => () => ({}) as never
  );
  const entry = entries[0]!;
  expect(entry.reserveSession).toBeTypeOf('function');
  const receipt = await entry.reserveSession!(
    { workspaceId: 'ws-builtin-create', machineId: m } as import('@lody/plugin-sdk').MachineRef,
    { requestId: 'req-1', prompt: 'Review issue #5565' },
    new AbortController().signal
  );
  expect(receipt.sessionId).toBe('00000000-0000-4000-8000-000000000001');
  expect(requests[1]).toEqual({
    method: 'plugin/session-create',
    params: {
      pluginId: 'feedback-triage',
      target: { workspaceId: 'ws-builtin-create', machineId: m },
      scope: 'machine',
      input: { requestId: 'req-1', prompt: 'Review issue #5565', skillIds: undefined },
    },
  });
});

it('isolates throwing plugin registrations while advancing revision and preserves configureProject across catalog refreshes', async () => {
  const { WorkspaceClientPlugins: FreshWorkspaceClientPlugins } =
    await import('../src/plugins/client-host-provider');
  const { clientDiagnostics } = await import('../src/plugins/client-diagnostics');
  const { createWorkspacePluginRegistry } =
    await import('../src/plugins/workspace-plugin-registry');
  const { WorkspacePluginReads } = await import('../src/plugins/workspace-client');

  const workspace = 'ws-tla-isolation';
  const owner = new FreshWorkspaceClientPlugins(workspace, 'tla-isolation');
  const reads = new WorkspacePluginReads(workspace);
  const projectWrites: Array<{
    machine: string;
    project: string;
    changes: Record<string, string | number | boolean>;
  }> = [];
  owner.projectWriter = async (_entry, machine, project, changes) => {
    projectWrites.push({ machine, project, changes });
  };

  let siblingMounted = false;
  let capturedEntry:
    | import('../src/plugins/client-host-provider').ClientCatalogInstallation
    | null = null;

  const makeHealthyEntry =
    (): import('../src/plugins/client-host-provider').ClientCatalogInstallation => {
      const entry: import('../src/plugins/client-host-provider').ClientCatalogInstallation = {
        workspaceId: workspace,
        machineId: 'm-1',
        sourceKey: 'workspace',
        pluginId: 'healthy-sibling',
        digest: 'v1',
        enabled: true,
        dev: {
          workspaceId: workspace,
          machineId: 'm-1',
          owner: true,
          manifest: {
            id: 'healthy-sibling',
            title: 'Healthy Sibling',
            version: '1.0.0',
            config: {
              branchPrefix: {
                type: 'string',
                scope: 'project',
                label: 'Branch prefix',
                default: 'feat/',
              },
            },
          },
        },
        definition: {
          kind: 'client-plugin',
          register: () => {
            siblingMounted = true;
            capturedEntry = owner.findInstallation('workspace', 'healthy-sibling') ?? null;
            return () => {
              siblingMounted = false;
            };
          },
        },
        registry: (...args) => createWorkspacePluginRegistry(entry, reads, owner)(...args),
      };
      return entry;
    };

  const throwingEntry: import('../src/plugins/client-host-provider').ClientCatalogInstallation = {
    workspaceId: workspace,
    machineId: 'm-1',
    sourceKey: 'workspace',
    pluginId: 'broken-sibling',
    digest: 'v1',
    enabled: true,
    dev: {
      workspaceId: workspace,
      machineId: 'm-1',
      owner: true,
      manifest: { id: 'broken-sibling', title: 'Broken Sibling', version: '1.0.0' },
    },
    definition: {
      kind: 'client-plugin',
      register: () => {
        throw new Error('synthetic register crash');
      },
    },
    registry: () => ({}) as never,
  };

  try {
    expect(owner.snapshot()).toBe(0);
    const firstHealthy = makeHealthyEntry();
    await owner.update([throwingEntry, firstHealthy]);

    expect(owner.snapshot()).toBeGreaterThan(0);
    expect(siblingMounted).toBe(true);
    expect(firstHealthy.configureProject).toBeUndefined();
    expect(Object.isFrozen(capturedEntry)).toBe(true);
    expect(clientDiagnostics.read(throwingEntry)).toContain(
      'registration_failed: Error: synthetic register crash'
    );

    // A subsequent catalog poll (e.g. machine presence update) replaces the catalog array with
    // fresh frozen records while ClientPluginHost.reconcile fast-paths the unchanged digest.
    const refreshedHealthy = makeHealthyEntry();
    expect(refreshedHealthy).not.toBe(capturedEntry);
    await owner.update([refreshedHealthy]);
    expect(Object.isFrozen(owner.installations()[0])).toBe(true);
    expect(owner.installations()[0]).not.toBe(refreshedHealthy);
    expect(owner.installations()[0]).toEqual(refreshedHealthy);

    await capturedEntry!.configureProject!('m-1', 'proj-1', { branchPrefix: 'release/' });
    expect(projectWrites).toEqual([
      { machine: 'm-1', project: 'proj-1', changes: { branchPrefix: 'release/' } },
    ]);

    // Disabling the installation revokes project configuration writes immediately.
    await owner.update([{ ...refreshedHealthy, enabled: false }]);
    await expect(
      capturedEntry!.configureProject!('m-1', 'proj-1', { branchPrefix: 'hotfix/' })
    ).rejects.toThrow('Project configuration unavailable');
  } finally {
    await owner.close();
  }
});

describe('plugin configuration scopes and E2EE project sharing', () => {
  it('enforces E2EE machine sharing rules and prunes obsolete keys in writeProjectConfig', async () => {
    const { writeProjectConfig } = await import('../src/plugins/project-config-write');
    type WorkspaceId = import('@lody/shared').WorkspaceId;

    const projectManifest = pluginManifestSchema.parse({
      id: 'proj-cfg',
      version: '1.0.0',
      title: 'Project Config',
      client: 'client.js',
      config: {
        branchPrefix: { type: 'string', scope: 'project', label: 'Branch prefix' },
        autoAssign: { type: 'boolean', scope: 'project', label: 'Auto assign' },
      },
    });

    let storedRow: unknown = {
      branchPrefix: 'legacy/',
      removedOldKey: 'obsolete',
    };
    const writer = {
      flockRowUpdate: async (
        _docId: string,
        _key: readonly string[],
        updater: (current: unknown) => unknown
      ) => {
        storedRow = updater(storedRow);
      },
    };

    const baseView = {
      machineId: 'm-1',
      removed: false,
      unavailable: false,
      canManage: false,
      sharedWithTeam: false,
      projects: [] as string[],
      deniedReason: null as string | null,
    };

    // Machine owner (`canManage: true`) can write even without `sharedWithTeam`.
    await writeProjectConfig({
      workspaceId: 'ws-e2ee' as WorkspaceId,
      machine: 'm-1',
      project: 'proj-a',
      manifest: projectManifest,
      changes: { autoAssign: true },
      writer: writer as never,
      check: () => {},
      readSharing: async () => ({ ...baseView, canManage: true }) as never,
    });
    expect(storedRow).toEqual({ branchPrefix: 'legacy/', autoAssign: true });

    // Team member with active `sharedWithTeam` and matching `projects` can write & clear optional field.
    await writeProjectConfig({
      workspaceId: 'ws-e2ee' as WorkspaceId,
      machine: 'm-1',
      project: 'proj-a',
      manifest: projectManifest,
      changes: { branchPrefix: null },
      writer: writer as never,
      check: () => {},
      readSharing: async () =>
        ({ ...baseView, sharedWithTeam: true, projects: ['proj-a'] }) as never,
    });
    expect(storedRow).toEqual({ autoAssign: true });

    // Rejected when removed, unavailable, deniedReason present, machine mismatch, or project unshared.
    for (const badView of [
      undefined,
      { ...baseView, machineId: 'm-other', canManage: true },
      { ...baseView, canManage: true, removed: true },
      { ...baseView, canManage: true, unavailable: true },
      {
        ...baseView,
        sharedWithTeam: true,
        projects: ['proj-a'],
        deniedReason: 'revoked',
      },
      { ...baseView, sharedWithTeam: true, projects: ['proj-other'] },
    ]) {
      await expect(
        writeProjectConfig({
          workspaceId: 'ws-e2ee' as WorkspaceId,
          machine: 'm-1',
          project: 'proj-a',
          manifest: projectManifest,
          changes: { branchPrefix: 'nope/' },
          writer: writer as never,
          check: () => {},
          readSharing: async () => badView as never,
        })
      ).rejects.toThrow('Project configuration forbidden');
    }
    expect(storedRow).toEqual({ autoAssign: true });
  });

  it('returns manifest defaults for unconfigured projects and reconciles live when setProjectRows publishes Flock updates', async () => {
    const { WorkspaceClientPlugins: FreshWorkspaceClientPlugins } =
      await import('../src/plugins/client-host-provider');
    const { createWorkspacePluginRegistry } =
      await import('../src/plugins/workspace-plugin-registry');
    const { WorkspacePluginReads } = await import('../src/plugins/workspace-client');
    const { projectConfigPrefix } = await import('@lody/shared');

    const workspaceId = 'ws-live-flock';
    const owner = new FreshWorkspaceClientPlugins(workspaceId, 'live-flock');
    const reads = new WorkspacePluginReads(workspaceId);
    const observedConfigs: Array<Record<string, unknown>> = [];

    const entry: import('../src/plugins/client-host-provider').ClientCatalogInstallation = {
      workspaceId,
      machineId: 'm-1',
      sourceKey: 'machine:m-1',
      pluginId: 'project-sync',
      digest: 'v1',
      enabled: true,
      dev: {
        workspaceId,
        machineId: 'm-1',
        owner: true,
        manifest: {
          id: 'project-sync',
          title: 'Project Sync',
          version: '1.0.0',
          client: 'client.js',
          config: {
            branchPrefix: {
              type: 'string',
              scope: 'project',
              label: 'Branch prefix',
              default: 'feat/',
            },
            strictChecks: {
              type: 'boolean',
              scope: 'project',
              label: 'Strict checks',
              default: false,
            },
          },
        },
      },
      definition: {
        kind: 'client-plugin',
        register: (lody) => {
          observedConfigs.push({
            ...lody.config.get({
              workspaceId,
              machineId: 'm-1',
              projectId: 'proj-1',
            } as import('@lody/plugin-sdk').ProjectRef),
          });
        },
      },
      registry: (...args) => createWorkspacePluginRegistry(entry, reads, owner)(...args),
    };

    try {
      await owner.update([entry]);
      expect(entry.readProject).toBeUndefined();
      // Unconfigured project does not throw and resolves manifest defaults.
      expect(owner.installations()[0]!.readProject?.('m-1', 'proj-1')).toEqual({});
      expect(observedConfigs).toEqual([{ branchPrefix: 'feat/', strictChecks: false }]);

      // Live Flock update with an obsolete key prunes the obsolete key, updates projectValues, and re-reconciles.
      await owner.setProjectRows([
        {
          key: [...projectConfigPrefix('m-1', 'project-sync'), 'proj-1'],
          value: {
            branchPrefix: 'release/',
            strictChecks: true,
            removedHistoricalKey: 123,
          },
        } as never,
      ]);
      const updatedRecord = owner.installations()[0]!;
      expect(Object.isFrozen(updatedRecord)).toBe(true);
      expect(updatedRecord.readProject?.('m-1', 'proj-1')).toEqual({
        branchPrefix: 'release/',
        strictChecks: true,
      });
      expect(updatedRecord.projectValues?.['proj-1']).toEqual({
        branchPrefix: 'release/',
        strictChecks: true,
      });
      expect(observedConfigs).toEqual([
        { branchPrefix: 'feat/', strictChecks: false },
        { branchPrefix: 'release/', strictChecks: true },
      ]);
    } finally {
      await owner.close();
    }
  });

  it('persists workspace-isolated client preferences and migrates legacy inline-attachments and pulse localStorage keys once', async () => {
    const { vi } = await import('vitest');
    const storage = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storage.set(k, v);
      },
      removeItem: (k: string) => {
        storage.delete(k);
      },
    });

    const {
      BUILTIN_CLIENT_PLUGINS_CONFIG_STORAGE_KEY,
      builtinClientCatalog,
      isBuiltinClientPluginEnabled,
      resetBuiltinClientPluginConfigCache,
      setBuiltinClientPluginEnabled,
    } = await import('../src/plugins/builtins/catalog');
    const { INLINE_ATTACHMENTS_PREFERENCES_STORAGE_KEY } =
      await import('../src/plugins/builtins/inline-attachments');
    const { PULSE_PREFERENCES_STORAGE_KEY } =
      await import('../src/plugins/builtins/pulse/preferences');
    const { WorkspaceClientPlugins: FreshWorkspaceClientPlugins } =
      await import('../src/plugins/client-host-provider');
    const { createWorkspacePluginRegistry } =
      await import('../src/plugins/workspace-plugin-registry');
    const { WorkspacePluginReads } = await import('../src/plugins/workspace-client');

    resetBuiltinClientPluginConfigCache();
    // Seed legacy unscoped localStorage records:
    // - inline-attachments with inner `enabled: false` and `autoInsert: 'manual'`
    // - pulse with numeric `sampleLimit: 25`
    storage.set(
      INLINE_ATTACHMENTS_PREFERENCES_STORAGE_KEY,
      JSON.stringify({ enabled: false, autoInsert: 'manual', chipDetail: 'full' })
    );
    storage.set(
      PULSE_PREFERENCES_STORAGE_KEY,
      JSON.stringify({ showSidebarEntry: false, defaultRange: '30d', sampleLimit: 25 })
    );

    const wsA = 'ws-legacy-migrate-a';
    const wsB = 'ws-isolated-b';
    setBuiltinClientPluginEnabled(wsA, 'inline-attachments', true);
    setBuiltinClientPluginEnabled(wsA, 'pulse', true);

    const ownerA = new FreshWorkspaceClientPlugins(wsA, 'migrate-a');
    const ownerB = new FreshWorkspaceClientPlugins(wsB, 'isolated-b');
    const readsA = new WorkspacePluginReads(wsA);
    const readsB = new WorkspacePluginReads(wsB);

    try {
      const catalogA = builtinClientCatalog(wsA, 'm', (e) =>
        createWorkspacePluginRegistry(e, readsA, ownerA)
      );
      await ownerA.update(catalogA);

      // Legacy `enabled: false` disables host enablement for wsA once so chips do not unexpectedly turn on.
      expect(isBuiltinClientPluginEnabled(wsA, 'inline-attachments')).toBe(false);
      const inlineA = ownerA.installations().find((e) => e.pluginId === 'inline-attachments')!;
      expect(inlineA.enabled).toBe(false);
      expect(inlineA.clientPreferences).toEqual({ autoInsert: 'manual', chipDetail: 'full' });

      // Legacy numeric Pulse `sampleLimit: 25` is coerced to string `'25'`.
      const pulseA = ownerA.installations().find((e) => e.pluginId === 'pulse')!;
      expect(pulseA.clientPreferences).toEqual({
        showSidebarEntry: false,
        defaultRange: '30d',
        sampleLimit: '25',
      });

      // Re-enabling inline-attachments in wsA stays enabled across cache reloads (migration is one-time).
      await ownerA.setClientPluginEnabled('inline-attachments', true);
      resetBuiltinClientPluginConfigCache();
      const reloadedA = builtinClientCatalog(wsA, 'm', (e) =>
        createWorkspacePluginRegistry(e, readsA, ownerA)
      );
      expect(isBuiltinClientPluginEnabled(wsA, 'inline-attachments')).toBe(true);
      expect(reloadedA.find((e) => e.pluginId === 'inline-attachments')?.clientPreferences).toEqual(
        {
          autoInsert: 'manual',
          chipDetail: 'full',
        }
      );

      // Updating Pulse preferences via configureClient in wsA does not bleed into wsB after legacy key removal.
      storage.delete(INLINE_ATTACHMENTS_PREFERENCES_STORAGE_KEY);
      storage.delete(PULSE_PREFERENCES_STORAGE_KEY);
      await pulseA.configureClient!({ defaultRange: '24h', sampleLimit: '100' });

      setBuiltinClientPluginEnabled(wsB, 'pulse', true);
      const catalogB = builtinClientCatalog(wsB, 'm', (e) =>
        createWorkspacePluginRegistry(e, readsB, ownerB)
      );
      await ownerB.update(catalogB);
      const pulseB = ownerB.installations().find((e) => e.pluginId === 'pulse')!;
      expect(pulseB.clientPreferences).toEqual({});

      const persistedRaw = JSON.parse(
        storage.get(BUILTIN_CLIENT_PLUGINS_CONFIG_STORAGE_KEY) ?? '{}'
      ) as Record<string, Record<string, unknown>>;
      expect(persistedRaw[wsA]?.pulse).toEqual({
        showSidebarEntry: false,
        defaultRange: '24h',
        sampleLimit: '100',
      });
      expect(persistedRaw[wsB]?.pulse).toBeUndefined();
    } finally {
      setBuiltinClientPluginEnabled(wsA, 'inline-attachments', false);
      setBuiltinClientPluginEnabled(wsA, 'pulse', false);
      setBuiltinClientPluginEnabled(wsB, 'pulse', false);
      resetBuiltinClientPluginConfigCache();
      await ownerA.close();
      await ownerB.close();
      vi.unstubAllGlobals();
    }
  });

  it('isolates concurrent WorkspaceClientPlugins stores and evicts all per-workspace registries on close', async () => {
    const {
      getActiveWorkspaceClientPlugins,
      getWorkspacePluginStore,
      WorkspaceClientPlugins: FreshWorkspaceClientPlugins,
    } = await import('../src/plugins/client-host-provider');
    const { createWorkspacePluginRegistry } =
      await import('../src/plugins/workspace-plugin-registry');
    const { WorkspacePluginReads } = await import('../src/plugins/workspace-client');
    const { peekWorkspaceShellRegistry, peekWorkspaceSidebarRowStore, publishPluginSidebarRows } =
      await import('../src/plugins/shell-surfaces');
    const { peekWorkspaceTranscriptRegistry } = await import('../src/plugins/transcript-surfaces');
    const { peekWorkspaceComposerRegistry, slashContributions } =
      await import('../src/plugins/composer-contributions');
    const { hasComposerTransforms, peekWorkspaceTransformRegistry, prepareComposerText } =
      await import('../src/plugins/composer-before-send');
    const { peekWorkspaceDraftComposerRegistry, registerPluginDraftComposer } =
      await import('../src/plugins/workspace-navigation');
    const { clientDiagnostics, peekWorkspaceDiagnosticsStore } =
      await import('../src/plugins/client-diagnostics');
    const { peekWorkspacePluginEvents } = await import('../src/plugins/client-events');
    const { composerDraftChanged, messageSubmitted } =
      await import('../src/plugins/session-events');

    const wsAId = 'ws-multi-isolation-a';
    const wsBId = 'ws-multi-isolation-b';
    const wsA = new FreshWorkspaceClientPlugins(wsAId, 'ns-a');
    const wsB = new FreshWorkspaceClientPlugins(wsBId, 'ns-b');
    const readsA = new WorkspacePluginReads(wsAId);
    const readsB = new WorkspacePluginReads(wsBId);

    const eventsA: string[] = [];
    const eventsB: string[] = [];

    const buildEntry = (
      workspaceId: string,
      owner: InstanceType<typeof FreshWorkspaceClientPlugins>,
      reads: InstanceType<typeof WorkspacePluginReads>,
      tag: 'A' | 'B',
      sink: string[]
    ): import('../src/plugins/client-host-provider').ClientCatalogInstallation => {
      const entry: import('../src/plugins/client-host-provider').ClientCatalogInstallation = {
        workspaceId,
        machineId: `m-${tag}`,
        sourceKey: 'workspace',
        pluginId: 'multi-probe',
        digest: `v1-${tag}`,
        enabled: true,
        dev: {
          workspaceId,
          machineId: `m-${tag}`,
          owner: true,
          manifest: {
            id: 'multi-probe',
            title: `Probe ${tag}`,
            version: '1.0.0',
          },
        },
        definition: {
          kind: 'client-plugin',
          register(lody) {
            lody.screens.add({
              id: 'home',
              title: `Home ${tag}`,
              Component: () => null,
            });
            lody.messages.renderBlock({
              id: `fence-${tag}`,
              languages: [`lang-${tag}`],
              Component: () => null,
            });
            lody.composer.slashCommands.add({
              name: `cmd-${tag.toLowerCase()}`,
              description: `Run ${tag}`,
              execute: () => {},
            });
            lody.composer.beforeSend(({ text }) => `${text} [${tag}]`);
            lody.events.on('ui.message.submitted', (e) => {
              sink.push(`submitted:${e.session.sessionId}`);
            });
            lody.events.on('ui.composer.draft', (e) => {
              sink.push(`draft:${e.session.sessionId}:${String(e.hasText)}`);
            });
          },
        },
        registry: (...args) => createWorkspacePluginRegistry(entry, reads, owner)(...args),
      };
      return entry;
    };

    const rawA = buildEntry(wsAId, wsA, readsA, 'A', eventsA);
    const rawB = buildEntry(wsBId, wsB, readsB, 'B', eventsB);
    const detachDraftA = registerPluginDraftComposer(wsAId, 'sess-a', () => {});
    const detachDraftB = registerPluginDraftComposer(wsBId, 'sess-b', () => {});
    const detachRowsA = publishPluginSidebarRows(wsAId, []);
    const detachRowsB = publishPluginSidebarRows(wsBId, []);

    try {
      await wsA.update([rawA]);
      await wsB.update([rawB]);

      expect(getActiveWorkspaceClientPlugins(wsAId)).toBe(wsA);
      expect(getActiveWorkspaceClientPlugins(wsBId)).toBe(wsB);
      expect(slashContributions(wsAId).map((c) => c.name)).toEqual(['cmd-a']);
      expect(slashContributions(wsBId).map((c) => c.name)).toEqual(['cmd-b']);

      const transformedA = await prepareComposerText(
        wsAId,
        'hello',
        new AbortController().signal,
        () => true,
        () => true
      );
      const transformedB = await prepareComposerText(
        wsBId,
        'hello',
        new AbortController().signal,
        () => true,
        () => true
      );
      expect(transformedA).toEqual({ changed: true, text: 'hello [A]' });
      expect(transformedB).toEqual({ changed: true, text: 'hello [B]' });

      clientDiagnostics.report(rawA, 'warn_a', 'only in A');
      clientDiagnostics.report(rawB, 'warn_b', 'only in B');
      expect(clientDiagnostics.read(rawA)).toEqual(['warn_a: only in A']);
      expect(clientDiagnostics.read(rawB)).toEqual(['warn_b: only in B']);

      const sessionA = { id: 'sess-a', machineId: 'm-A' } as never;
      const sessionB = { id: 'sess-b', machineId: 'm-B' } as never;
      composerDraftChanged(wsAId, sessionA, true);
      composerDraftChanged(wsAId, sessionA, true); // deduplicated in wsA
      messageSubmitted(wsAId, sessionA);
      await Promise.resolve();
      await Promise.resolve();
      expect(eventsA).toEqual(['draft:sess-a:true', 'submitted:sess-a']);
      expect(eventsB).toEqual([]);

      // Closing wsA disposes and evicts every wsA registry without affecting wsB.
      await wsA.close();
      expect(getActiveWorkspaceClientPlugins(wsAId)).toBeUndefined();
      expect(getWorkspacePluginStore(wsAId)).toBeUndefined();
      expect(peekWorkspaceShellRegistry(wsAId)).toBeUndefined();
      expect(peekWorkspaceSidebarRowStore(wsAId)).toBeUndefined();
      expect(peekWorkspaceTranscriptRegistry(wsAId)).toBeUndefined();
      expect(peekWorkspaceComposerRegistry(wsAId)).toBeUndefined();
      expect(peekWorkspaceTransformRegistry(wsAId)).toBeUndefined();
      expect(peekWorkspaceDraftComposerRegistry(wsAId)).toBeUndefined();
      expect(peekWorkspaceDiagnosticsStore(wsAId)).toBeUndefined();
      expect(peekWorkspacePluginEvents(wsAId)).toBeUndefined();
      expect(slashContributions(wsAId)).toEqual([]);
      expect(hasComposerTransforms(wsAId)).toBe(false);
      expect(clientDiagnostics.read(rawA)).toEqual([]);

      // wsB remains completely functional.
      expect(getActiveWorkspaceClientPlugins(wsBId)).toBe(wsB);
      expect(slashContributions(wsBId).map((c) => c.name)).toEqual(['cmd-b']);
      expect(clientDiagnostics.read(rawB)).toEqual(['warn_b: only in B']);
      expect(peekWorkspaceShellRegistry(wsBId)?.getByKind('screen')).toHaveLength(1);
      expect(peekWorkspaceTranscriptRegistry(wsBId)?.getBlocks()).toHaveLength(1);
      messageSubmitted(wsBId, sessionB);
      await Promise.resolve();
      await Promise.resolve();
      expect(eventsB).toEqual(['submitted:sess-b']);
    } finally {
      detachDraftA();
      detachDraftB();
      detachRowsA();
      detachRowsB();
      await wsA.close();
      await wsB.close();
      expect(getWorkspacePluginStore(wsBId)).toBeUndefined();
      expect(peekWorkspaceShellRegistry(wsBId)).toBeUndefined();
      expect(peekWorkspaceTranscriptRegistry(wsBId)).toBeUndefined();
    }
  });
});

it('evicts oldest unsubscribed idle entries in PluginQueryRegistry while retaining active subscribers and cleaning up on abort', async () => {
  const owner = new AbortController();
  const registry = new PluginQueryRegistry(owner.signal, 2);
  const resolvedValues = new Map<string, number>();

  const makeHandle = (target: string, initialValue: number) => {
    resolvedValues.set(target, initialValue);
    return registry.query('status', 'machine', target, {}, async () => {
      return resolvedValues.get(target) ?? 0;
    });
  };

  const waitReady = async (handle: ReturnType<typeof makeHandle>) => {
    if (handle.getSnapshot().status === 'ready') return;
    const ready = Promise.withResolvers<void>();
    const unsub = handle.subscribe(() => {
      if (handle.getSnapshot().status === 'ready') ready.resolve();
    });
    try {
      await ready.promise;
    } finally {
      unsub();
    }
  };

  // Keep hPinned actively subscribed while cycling 3 unsubscribed keys through maxIdleEntries=2.
  const hPinned = makeHandle('m-pinned', 100);
  const unsubPinned = hPinned.subscribe(() => {});
  await waitReady(hPinned);
  expect(hPinned.getSnapshot()).toMatchObject({ status: 'ready', data: 100 });

  const h1 = makeHandle('m-1', 1);
  await waitReady(h1);
  expect(h1.getSnapshot()).toMatchObject({ status: 'ready', data: 1 });

  const h2 = makeHandle('m-2', 2);
  await waitReady(h2);
  expect(h2.getSnapshot()).toMatchObject({ status: 'ready', data: 2 });

  // Adding a 3rd idle entry evicts oldest idle ('m-1') while keeping 'm-2' and active 'm-pinned'.
  const h3 = makeHandle('m-3', 3);
  await waitReady(h3);

  // Re-querying 'm-2' hits the retained idle entry (still ready: 2), whereas evicted 'm-1' starts fresh in loading.
  expect(makeHandle('m-2', 22)).toBe(h2);
  expect(h2.getSnapshot()).toMatchObject({ status: 'ready', data: 2 });
  const h1Fresh = makeHandle('m-1', 11);
  expect(h1Fresh).not.toBe(h1);
  expect(h1Fresh.getSnapshot().status).toBe('loading');
  expect(hPinned.getSnapshot()).toMatchObject({ status: 'ready', data: 100 });

  unsubPinned();
  owner.abort();
});

it('pools IndexedDB handles per namespace, uses readonly for get, guards late commit aborts, evicts failed opens, and closes storageNamespace on WorkspaceClientPlugins.close', async () => {
  await import('fake-indexeddb/auto');
  const { vi } = await import('vitest');
  const { clientStorage, closeClientPluginStorage } = await import('../src/plugins/client-storage');
  const { WorkspaceClientPlugins: FreshWorkspaceClientPlugins } =
    await import('../src/plugins/client-host-provider');

  await closeClientPluginStorage();

  const realOpen = globalThis.indexedDB.open.bind(globalThis.indexedDB);
  const openCallsByDb = new Map<string, number>();
  const txModesByDb = new Map<string, Array<IDBTransactionMode | undefined>>();
  const closeCallsByDb = new Map<string, number>();
  let failFirstPooledOpen = true;
  let failNextTransactionClosed = false;
  let onCommitStageReady: (() => void) | null = null;

  const openSpy = vi
    .spyOn(globalThis.indexedDB, 'open')
    .mockImplementation(((name: string, version?: number) => {
      openCallsByDb.set(name, (openCallsByDb.get(name) ?? 0) + 1);
      if (name === 'lody-plugin-storage:ns-pooled' && failFirstPooledOpen) {
        failFirstPooledOpen = false;
        const fakeReq = {
          error: new Error('transient IDB open failure'),
          onsuccess: null as ((ev: Event) => unknown) | null,
          onerror: null as ((ev: Event) => unknown) | null,
          onupgradeneeded: null as ((ev: IDBVersionChangeEvent) => unknown) | null,
          onblocked: null as ((ev: Event) => unknown) | null,
        } as unknown as IDBOpenDBRequest;
        queueMicrotask(() => {
          fakeReq.onerror?.(new Event('error'));
        });
        return fakeReq;
      }

      const req = realOpen(name, version);
      req.addEventListener('success', () => {
        const db = req.result;
        const realTx = db.transaction.bind(db);
        db.transaction = ((
          storeNames: string | Iterable<string>,
          mode?: IDBTransactionMode,
          options?: IDBTransactionOptions
        ) => {
          if (failNextTransactionClosed) {
            failNextTransactionClosed = false;
            throw new DOMException('The database connection is closing.', 'InvalidStateError');
          }
          const list = txModesByDb.get(name) ?? [];
          list.push(mode);
          txModesByDb.set(name, list);
          const tx = realTx(storeNames, mode, options);
          if (onCommitStageReady) {
            const triggerLateAbort = onCommitStageReady;
            onCommitStageReady = null;
            tx.abort = () => {
              throw new DOMException('The transaction has finished.', 'InvalidStateError');
            };
            const realObjectStore = tx.objectStore.bind(tx);
            tx.objectStore = ((storeName: string) => {
              const storeObj = realObjectStore(storeName);
              const realPut = storeObj.put.bind(storeObj);
              storeObj.put = ((value: unknown, key?: IDBValidKey) => {
                const putReq = realPut(value, key);
                triggerLateAbort();
                return putReq;
              }) as typeof storeObj.put;
              return storeObj;
            }) as typeof tx.objectStore;
          }
          return tx;
        }) as typeof db.transaction;

        const realClose = db.close.bind(db);
        db.close = () => {
          closeCallsByDb.set(name, (closeCallsByDb.get(name) ?? 0) + 1);
          realClose();
        };
      });
      return req;
    }) as typeof globalThis.indexedDB.open);

  const life = new AbortController();
  try {
    const store = clientStorage('ns-pooled', 'plugin-a', life.signal);

    // Initial open failure is evicted from the pool so the next call retries and succeeds.
    await expect(store.get('k1')).rejects.toThrow('transient IDB open failure');
    expect(openCallsByDb.get('lody-plugin-storage:ns-pooled')).toBe(1);

    // 5 sequential + concurrent operations reuse the single pooled connection.
    await store.set('k1', { count: 1 });
    const [readDuringBatch, casUpdated, _setSecond] = await Promise.all([
      store.get('k1'),
      store.update('k1', { count: 1 }, { count: 2 }),
      store.set('k2', 'hello'),
    ]);
    const finalK1 = await store.get('k1');

    expect(readDuringBatch).toEqual({ count: 1 });
    expect(casUpdated).toBe(true);
    expect(finalK1).toEqual({ count: 2 });
    expect(openCallsByDb.get('lody-plugin-storage:ns-pooled')).toBe(2);
    expect(txModesByDb.get('lody-plugin-storage:ns-pooled')).toEqual([
      'readwrite',
      'readonly',
      'readwrite',
      'readwrite',
      'readonly',
    ]);

    // Late signal abort while IndexedDB has already entered commit never throws an uncaught DOMException.
    const lateController = new AbortController();
    let lateAbortTriggered = false;
    onCommitStageReady = () => {
      lateAbortTriggered = true;
      lateController.abort();
    };
    const lateStore = clientStorage('ns-pooled', 'plugin-a', lateController.signal);
    const commitWrite = lateStore.set('k-late', 'committed');
    await expect(commitWrite).resolves.toBeUndefined();
    expect(lateAbortTriggered).toBe(true);
    expect(await store.get('k-late')).toBe('committed');

    // Unexpectedly closed handle throwing InvalidStateError on db.transaction evicts and reopens once.
    failNextTransactionClosed = true;
    expect(await store.get('k2')).toBe('hello');
    expect(openCallsByDb.get('lody-plugin-storage:ns-pooled')).toBe(3);

    // closeClientPluginStorage(namespace) closes that namespace's pooled handle cleanly.
    await closeClientPluginStorage('ns-pooled');
    expect(closeCallsByDb.get('lody-plugin-storage:ns-pooled')).toBe(1);
    expect(await store.get('k2')).toBe('hello');
    expect(openCallsByDb.get('lody-plugin-storage:ns-pooled')).toBe(4);

    // WorkspaceClientPlugins.close() closes this.storageNamespace (not this.workspaceId).
    const e2eeOwner = new FreshWorkspaceClientPlugins('ws-logical-id', 'e2ee-encrypted-ns');
    await clientStorage('e2ee-encrypted-ns', 'plugin-a', life.signal).set('secretKey', 'ok');
    expect(openCallsByDb.get('lody-plugin-storage:e2ee-encrypted-ns')).toBe(1);
    await e2eeOwner.close();
    expect(closeCallsByDb.get('lody-plugin-storage:e2ee-encrypted-ns')).toBe(1);
  } finally {
    onCommitStageReady = null;
    life.abort();
    openSpy.mockRestore();
    await closeClientPluginStorage();
  }
});

it('dispatches ClientPluginEvents per workspace without cloning unsubscribed payloads and preserves turn stopReason across events and sessionDetail', async () => {
  const { ClientPluginEvents, acquireWorkspacePluginEvents, releaseWorkspacePluginEvents } =
    await import('../src/plugins/client-events');
  const { PluginTurnTransitions } = await import('../src/plugins/session-events');
  const { readPluginHistory } = await import('../src/plugins/workspace-history');
  const { createLoroSessionData } = await import('@lody/shared/session-data');
  const { buildSessionDoc } = await import('./conversation-view-fixtures');

  const directBus = new ClientPluginEvents();
  const subLife = new AbortController();
  const errors: unknown[] = [];
  const receivedWs1: string[] = [];

  try {
    const unsub = directBus
      .subscribe('ws-1', subLife.signal, (e) => errors.push(e))
      .on('ui.message.submitted', (e) => {
        receivedWs1.push(e.session.sessionId);
      });

    // Uncloneable payload published to ws-2 must neither clone nor wake ws-1 listeners.
    directBus.publish('ui.message.submitted', {
      workspace: { workspaceId: 'ws-2' } as never,
      session: { workspaceId: 'ws-2', machineId: 'm-2', sessionId: 's-2' } as never,
      project: (() => {}) as never,
    });
    // Unsubscribed event type on ws-1 also skips cloning completely.
    directBus.publish('ui.command.invoked', {
      workspace: { workspaceId: 'ws-1' } as never,
      commandId: 'noop',
      session: (() => {}) as never,
    });
    directBus.publish('ui.message.submitted', {
      workspace: { workspaceId: 'ws-1' } as never,
      session: { workspaceId: 'ws-1', machineId: 'm-1', sessionId: 's-1' } as never,
    });
    await Promise.resolve();
    expect(receivedWs1).toEqual(['s-1']);
    expect(errors).toEqual([]);

    // Unsubscribing cleans up the workspace/type listener maps so subsequent publishes do not clone.
    unsub();
    directBus.publish('ui.message.submitted', {
      workspace: { workspaceId: 'ws-1' } as never,
      session: (() => {}) as never,
    });
    await Promise.resolve();
    expect(receivedWs1).toEqual(['s-1']);
    expect(errors).toEqual([]);
  } finally {
    subLife.abort();
    directBus.dispose();
  }

  // Verify session.turn.completed emits end_turn, cancelled, error, and forwards agentRoleId.
  const ownerToken = {};
  const wsBus = acquireWorkspacePluginEvents('ws-turn-reasons', ownerToken);
  const turnLife = new AbortController();
  const completedEvents: Array<import('@lody/plugin-sdk').ClientHostEventMap['session.turn.completed']> =
    [];
  try {
    wsBus
      .subscribe('ws-turn-reasons', turnLife.signal, (e) => {
        throw e;
      })
      .on('session.turn.completed', (event) => {
        completedEvents.push(event);
      });

    const sessionMeta = {
      id: 's-turns',
      machineId: 'm-1',
      agentRoleId: 'role-reviewer',
    } as import('../src/plugins/session-events').SessionIdentity;
    const transitions = new PluginTurnTransitions();
    const baseTurn = {
      role: 'assistant' as const,
      timestamp: '2026-12-10T00:00:00.000Z',
      fileDiff: [],
    };
    transitions.observe('ws-turn-reasons', sessionMeta, []);
    transitions.observe('ws-turn-reasons', sessionMeta, [
      { ...baseTurn, id: 'a-ok', userTurnId: 'u-1', startedAt: 1_000 },
      { ...baseTurn, id: 'a-cancel', userTurnId: 'u-2' },
      { ...baseTurn, id: 'a-fail', userTurnId: 'u-3' },
    ]);
    transitions.observe('ws-turn-reasons', sessionMeta, [
      { ...baseTurn, id: 'a-ok', userTurnId: 'u-1', startedAt: 1_000, endedAt: 2_250, finished: true },
      { ...baseTurn, id: 'a-cancel', userTurnId: 'u-2', status: 'canceled', finished: true },
      { ...baseTurn, id: 'a-fail', userTurnId: 'u-3', status: 'failed', finished: true },
    ]);
    await Promise.resolve();

    expect(completedEvents).toMatchObject([
      {
        turnId: 'a-ok',
        userTurnId: 'u-1',
        agentRoleId: 'role-reviewer',
        stopReason: 'end_turn',
        durationMs: 1_250,
      },
      {
        turnId: 'a-cancel',
        userTurnId: 'u-2',
        agentRoleId: 'role-reviewer',
        stopReason: 'cancelled',
      },
      {
        turnId: 'a-fail',
        userTurnId: 'u-3',
        agentRoleId: 'role-reviewer',
        stopReason: 'error',
      },
    ]);
  } finally {
    turnLife.abort();
    releaseWorkspacePluginEvents('ws-turn-reasons', wsBus);
  }

  // Verify readPluginHistory ('sessionDetail') preserves stopReason on recentTurns.
  const sessionId = 's-detail-stop-reason' as import('@lody/shared').SessionId;
  const doc = buildSessionDoc([
    {
      id: 'u-1',
      role: 'user',
      timestamp: '2026-12-10T00:00:00.000Z',
      items: [{ type: 'text', text: 'Run checks' }],
      fileDiff: [],
    },
    {
      id: 'a-1',
      role: 'assistant',
      userTurnId: 'u-1',
      timestamp: '2026-12-10T00:00:05.000Z',
      finished: true,
      items: [{ type: 'text', text: 'All green' }],
      fileDiff: [],
    },
    {
      id: 'a-2',
      role: 'assistant',
      userTurnId: 'u-1',
      timestamp: '2026-12-10T00:00:10.000Z',
      status: 'failed',
      finished: true,
      items: [{ type: 'text', text: ' crashed' }],
      fileDiff: [],
    },
  ]);
  const sessionData = createLoroSessionData({ sessionId, doc });
  let storeLeases = 0;
  const runtime = {
    async acquireSessionStore() {
      storeLeases++;
      return {
        sessionData,
        getState: () => ({ mq: [] }),
      };
    },
    releaseSessionStoreRef() {
      storeLeases--;
    },
  };
  try {
    const detail = (await readPluginHistory(
      runtime as never,
      {
        session: { workspaceId: 'w', machineId: 'm-1', sessionId },
        title: 'Stop reason check',
      } as never,
      'sessionDetail',
      { recentTurnLimit: 10 },
      new AbortController().signal
    )) as import('@lody/plugin-sdk').SessionDetail;

    expect(detail.recentTurns).toMatchObject([
      { turnId: 'u-1', role: 'user', finished: true },
      { turnId: 'a-1', role: 'assistant', finished: true, stopReason: 'end_turn' },
      { turnId: 'a-2', role: 'assistant', finished: true, stopReason: 'error' },
    ]);
    expect('stopReason' in detail.recentTurns[0]!).toBe(false);
    expect(storeLeases).toBe(0);
  } finally {
    sessionData.dispose();
  }
});

it('hardens readWorkspaceResource PR URLs, HTTP fetch status, and AbortSignal lease release, and projects nextRunAt in schedules snapshots', async () => {
  const { vi } = await import('vitest');
  const { readWorkspaceResource } = await import('../src/plugins/workspace-resources');
  const { installGitHubTokenPort } = await import('../src/lib/github-token-port');
  const { invalidateGitHubTokensForWorkspace } = await import('../src/lib/github-token');
  const { workspaceSnapshotSource } = await import('../src/plugins/workspace-snapshot-source');
  const { snapshotBindings } = await import('../src/plugins/raw-snapshots');

  const workspaceId = 'ws-resource-hardening';
  const machineId = 'm-1' as import('@lody/shared').MachineId;
  const projectRef = {
    workspaceId,
    machineId,
    projectId: 'proj-1',
  } as import('@lody/plugin-sdk').ProjectRef;
  const sessionRef = {
    workspaceId,
    machineId,
    sessionId: 'sess-1',
    projectId: 'proj-1',
  } as import('@lody/plugin-sdk').SessionRef;

  const projects = new Map([
    [
      `${machineId}:proj-1`,
      {
        key: `${machineId}:proj-1`,
        machineId,
        project: {
          id: 'proj-1',
          name: 'Repo',
          machineId,
          githubRepoFullName: 'Org/Repo',
        },
      },
    ],
  ]);
  const sessions = [
    {
      id: 'sess-1',
      machineId,
      project: { kind: 'local', localProjectId: 'proj-1' },
    },
  ] as unknown as readonly import('@lody/shared').SessionMeta[];

  const uninstallGitHub = installGitHubTokenPort({
    async getRepoToken() {
      return {
        success: true,
        token: 'ghs_test_token',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      };
    },
    async getOperationToken() {
      return {
        success: true,
        token: 'ghs_test_token',
        tokenSource: 'app',
      };
    },
  });

  let previewHttpStatus = 200;
  let previewBody = 'export const ok = true;\n';
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === 'https://api.github.com/repos/Org/Repo/pulls/42') {
      return new Response(
        JSON.stringify({
          number: 42,
          node_id: 'PR_kwDO123',
          title: 'Harden plugin boundaries',
          body: '',
          state: 'closed',
          merged: true,
          draft: false,
          html_url: 'https://github.com/Org/Repo/pull/42',
          base: { ref: 'main', sha: '1111111' },
          head: { ref: 'fix/plugins', sha: '2222222' },
          user: null,
          created_at: '2026-12-10T00:00:00Z',
          updated_at: '2026-12-10T01:00:00Z',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    if (url.startsWith('https://files.example.test/preview')) {
      return new Response(previewBody, { status: previewHttpStatus });
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  }) as typeof fetch);

  let diffReady = Promise.withResolvers<void>();
  let storeLeases = 0;
  const runtime = {
    workspaceId,
    async requestFilePreview() {
      return {
        status: 'resource' as const,
        kind: 'text' as const,
        path: 'src/index.ts',
        sizeBytes: 32,
        url: 'https://files.example.test/preview',
        external: false,
      };
    },
    async acquireSessionStore() {
      storeLeases++;
      return {
        history: {
          ready: diffReady.promise,
          indexOf: () => 0,
          acquireRange: () => ({ ready: Promise.resolve(), release: () => {} }),
          turn: () => ({ fileDiff: [] }),
        },
      };
    },
    releaseSessionStoreRef() {
      storeLeases--;
    },
  };

  try {
    const signal = new AbortController().signal;

    // 1. GitHub PR URL parsing accepts subpaths, hashes, query params, and trailing slashes on github.com,
    // while rejecting foreign hosts, non-https, mismatched repos, and mismatched number+url.
    const pr = await readWorkspaceResource(
      runtime as never,
      'user-1',
      new Set([machineId]),
      projects as never,
      sessions,
      undefined,
      projectRef,
      'pullRequests',
      { url: 'https://github.com/org/repo/pull/42/files?diff=split#issuecomment-1' },
      signal
    );
    expect(pr).toEqual({
      number: 42,
      url: 'https://github.com/Org/Repo/pull/42',
      headSha: '2222222',
      state: 'merged',
      draft: false,
      ciStatus: 'unknown',
    });

    for (const badInput of [
      { url: 'https://evil.example/org/repo/pull/42' },
      { url: 'http://github.com/org/repo/pull/42' },
      { url: 'https://github.com/other/repo/pull/42' },
      { url: 'https://github.com/org/repo/issues/42' },
      { number: 99, url: 'https://github.com/org/repo/pull/42' },
    ]) {
      await expect(
        readWorkspaceResource(
          runtime as never,
          'user-1',
          new Set([machineId]),
          projects as never,
          sessions,
          undefined,
          projectRef,
          'pullRequests',
          badInput,
          signal
        )
      ).rejects.toThrow('Invalid pull request');
    }

    // 2. filePreview checks res.ok and rejects HTTP 404 / 500 instead of returning error body text.
    previewHttpStatus = 404;
    previewBody = '404 Not Found';
    await expect(
      readWorkspaceResource(
        runtime as never,
        'user-1',
        new Set([machineId]),
        projects as never,
        sessions,
        undefined,
        sessionRef,
        'filePreview',
        { path: 'src/index.ts' },
        signal
      )
    ).rejects.toThrow('File unavailable');

    previewHttpStatus = 500;
    previewBody = 'Internal Server Error';
    await expect(
      readWorkspaceResource(
        runtime as never,
        'user-1',
        new Set([machineId]),
        projects as never,
        sessions,
        undefined,
        sessionRef,
        'filePreview',
        { path: 'src/index.ts' },
        signal
      )
    ).rejects.toThrow('File unavailable');

    previewHttpStatus = 200;
    previewBody = 'export const ok = true;\n';
    await expect(
      readWorkspaceResource(
        runtime as never,
        'user-1',
        new Set([machineId]),
        projects as never,
        sessions,
        undefined,
        sessionRef,
        'filePreview',
        { path: 'src/index.ts' },
        signal
      )
    ).resolves.toEqual({
      path: 'src/index.ts',
      kind: 'file',
      content: 'export const ok = true;\n',
      truncated: false,
    });

    // 3. Aborting signal during sessionDiff turn lookup rejects and still releases the session store lease.
    const abortDiff = new AbortController();
    const pendingDiff = readWorkspaceResource(
      runtime as never,
      'user-1',
      new Set([machineId]),
      projects as never,
      sessions,
      undefined,
      sessionRef,
      'sessionDiff',
      { turnId: 't-1' },
      abortDiff.signal
    );
    await Promise.resolve();
    expect(storeLeases).toBe(1);
    abortDiff.abort();
    diffReady.resolve();
    await expect(pendingDiff).rejects.toThrow();
    expect(storeLeases).toBe(0);

    // 4. Tier-2 schedules snapshot preserves nextRunAt when joined with schedule runtimes.
    const src = workspaceSnapshotSource(
      runtime as never,
      'user-1',
      sessions,
      [],
      projects as never,
      [],
      [
        {
          scheduleId: 'sched-nightly',
          title: 'Nightly Regression',
          enabled: true,
          machineId,
          nextRunAt: 1_766_000_000_000,
        } as never,
      ]
    );
    const snapPort = snapshotBindings(
      workspaceId,
      'probe',
      new AbortController().signal,
      () => src,
      () => () => {}
    );
    const scheduleSnap = await snapPort.unstable.readSnapshot({
      kind: 'workspace-state',
      workspace: { workspaceId } as import('@lody/plugin-sdk').WorkspaceRef,
      path: ['schedules', 'sched-nightly'],
    });
    expect(scheduleSnap.doc).toEqual({
      scheduleId: 'sched-nightly',
      title: 'Nightly Regression',
      enabled: true,
      machineId,
      nextRunAt: 1_766_000_000_000,
    });
  } finally {
    fetchSpy.mockRestore();
    invalidateGitHubTokensForWorkspace(workspaceId);
    uninstallGitHub();
  }
});

it('runs composer.beforeSend transforms in descending priority order with pluginId tie-breaking and aborts pending confirmations cleanly', async () => {
  const { WorkspaceClientPlugins } = await import('../src/plugins/client-host-provider');
  const { createWorkspacePluginRegistry } =
    await import('../src/plugins/workspace-plugin-registry');
  const { WorkspacePluginReads } = await import('../src/plugins/workspace-client');
  const {
    confirmPluginPrompt,
    prepareComposerText,
    requestPluginConfirmation,
    setPluginConfirmHandlerForTests,
  } = await import('../src/plugins/composer-before-send');

  const workspaceId = 'ws-before-send-priority';
  const owner = new WorkspaceClientPlugins(workspaceId, 'ns-priority');
  const reads = new WorkspacePluginReads(workspaceId);

  const makeEntry = (
    pluginId: string,
    register: import('@lody/plugin-sdk/client').ClientPluginDefinition['register']
  ): import('../src/plugins/client-host-provider').ClientCatalogInstallation => {
    const entry: import('../src/plugins/client-host-provider').ClientCatalogInstallation = {
      workspaceId,
      machineId: 'm-1',
      sourceKey: 'workspace',
      pluginId,
      digest: `v1-${pluginId}`,
      enabled: true,
      dev: {
        workspaceId,
        machineId: 'm-1',
        owner: true,
        manifest: {
          id: pluginId,
          title: pluginId,
          version: '1.0.0',
        },
      },
      definition: { kind: 'client-plugin', register },
      registry: (...args) => createWorkspacePluginRegistry(entry, reads, owner)(...args),
    };
    return entry;
  };

  // Register deliberately out of priority and alphabetical order:
  // - zeta: default priority (0)
  // - beta: priority 5
  // - alpha: priority 5 (tie-breaks before beta via pluginId)
  // - top: priority 10
  const entries = [
    makeEntry('zeta', (lody) => {
      lody.composer.beforeSend(({ text }) => `${text} -> zeta(0)`);
    }),
    makeEntry('beta', (lody) => {
      lody.composer.beforeSend(({ text }) => `${text} -> beta(5)`, { priority: 5 });
    }),
    makeEntry('alpha', (lody) => {
      lody.composer.beforeSend(({ text }) => `${text} -> alpha(5)`, { priority: 5 });
    }),
    makeEntry('top', (lody) => {
      lody.composer.beforeSend(({ text }) => `${text} -> top(10)`, { priority: 10 });
    }),
  ];

  try {
    await owner.update(entries);

    // Without a mounted dialog provider or test handler, confirmPluginPrompt fails closed (false).
    setPluginConfirmHandlerForTests(null);
    expect(await confirmPluginPrompt('draft')).toBe(false);

    const observedPreviews: string[] = [];
    setPluginConfirmHandlerForTests(({ previewCode }) => {
      observedPreviews.push(previewCode ?? '');
      return true;
    });

    const result = await prepareComposerText(
      workspaceId,
      'start',
      new AbortController().signal,
      () => true,
      confirmPluginPrompt
    );
    expect(result).toEqual({
      changed: true,
      text: 'start -> top(10) -> alpha(5) -> beta(5) -> zeta(0)',
    });
    expect(observedPreviews).toEqual(['start -> top(10) -> alpha(5) -> beta(5) -> zeta(0)']);

    // Aborting signal while confirmation is awaiting immediately resolves requestPluginConfirmation(false)
    // and throws AbortError at prepareComposerText's post-confirm signal fence.
    const pendingConfirm = Promise.withResolvers<boolean>();
    setPluginConfirmHandlerForTests(() => pendingConfirm.promise);
    const abortDuringConfirm = new AbortController();
    const directConfirm = requestPluginConfirmation({
      title: 'Confirm',
      description: 'Pending check',
      signal: abortDuringConfirm.signal,
    });
    const preparedDuringAbort = prepareComposerText(
      workspaceId,
      'start',
      abortDuringConfirm.signal,
      () => true,
      confirmPluginPrompt
    );
    await Promise.resolve();
    await Promise.resolve();
    abortDuringConfirm.abort();
    expect(await directConfirm).toBe(false);
    await expect(preparedDuringAbort).rejects.toMatchObject({ name: 'AbortError' });
  } finally {
    setPluginConfirmHandlerForTests(null);
    await owner.close();
  }
});

it('renders joined session-worktree rows without unknown lock noise, guards busy/waiting archival, and archives idle worktrees', async () => {
  const { vi } = await import('vitest');
  const { JSDOM } = await import('jsdom');
  const { act, createElement, useState } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { ClientHostProvider, lodyCommands } = await import('@lody/plugin-sdk/client');
  const { builtinClientCatalog } = await import('../src/plugins/builtins/catalog');
  const { WorkspacePluginReads } = await import('../src/plugins/workspace-client');
  const { createTestI18n, withTestI18n } = await import('./test-i18n');

  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'https://lody.test',
  });
  for (const key of [
    'window',
    'document',
    'navigator',
    'HTMLElement',
    'HTMLButtonElement',
    'Element',
    'Node',
    'Text',
    'Event',
    'MouseEvent',
    'KeyboardEvent',
    'FocusEvent',
    'CustomEvent',
    'MutationObserver',
    'getComputedStyle',
  ] as const) {
    vi.stubGlobal(key, dom.window[key]);
  }
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('BASE_UI_ANIMATIONS_DISABLED', true);
  Object.defineProperty(dom.window.Element.prototype, 'getAnimations', {
    configurable: true,
    writable: true,
    value: (): Animation[] => [],
  });

  const workspaceId = 'ws-worktrees-surface';
  const machineId = 'm-worktrees';
  const projectId = 'proj-lody';
  const project: import('@lody/plugin-sdk').ProjectRef = {
    workspaceId,
    machineId,
    projectId,
  } as import('@lody/plugin-sdk').ProjectRef;
  const workspace: import('@lody/plugin-sdk').WorkspaceRef = {
    workspaceId,
  } as import('@lody/plugin-sdk').WorkspaceRef;

  const catalog = builtinClientCatalog(workspaceId, machineId, () => () => ({}) as never);
  const worktreesEntry = catalog.find((entry) => entry.pluginId === 'worktrees');
  expect(worktreesEntry).toBeDefined();
  expect(worktreesEntry!.dev.manifest.permissions).toEqual(['sessions.write']);

  let registeredPage:
    | {
        readonly id: string;
        readonly title: string | (() => string);
        readonly Component: import('react').ComponentType<
          import('@lody/plugin-sdk/client').ProjectPageProps
        >;
      }
    | undefined;
  worktreesEntry!.definition!.register({
    project: {
      pages: {
        add(spec) {
          registeredPage = spec;
        },
      },
    },
  } as never);
  expect(registeredPage?.id).toBe('worktrees');
  expect(typeof registeredPage?.title).toBe('function');
  const PageComponent = registeredPage!.Component;

  const scope = new AbortController();
  const reads = new WorkspacePluginReads(workspaceId);
  const readBindings = reads.bindings(scope.signal, 'worktrees');

  const openedSessions: import('@lody/plugin-sdk').SessionRef[] = [];
  const toasts: string[] = [];
  const executedCommands: Array<{
    target: unknown;
    command: unknown;
    input: unknown;
  }> = [];
  let archiveGate: PromiseWithResolvers<void> | null = null;
  let archiveError: Error | null = null;

  const hostBindings = {
    ...readBindings,
    PluginSecretField: () => null,
    PluginConfigForm: () => null,
    SidebarRow: () => null,
    SessionRow: () => null,
    usePluginConfig: () => ({ values: {}, set: async () => {} }),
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
    useQuery: () => ({ status: 'loading' as const }),
    useMutation: () => ({ pending: false, mutate: async () => undefined as never }),
    useLodyCommand: ((target, command) => {
      const [active, setActive] = useState(0);
      return {
        pending: active > 0,
        mutate: async (input: unknown) => {
          if (!worktreesEntry!.dev.manifest.permissions?.includes('sessions.write')) {
            throw Object.assign(new Error('Undeclared plugin permission'), { code: 'forbidden' });
          }
          setActive((n) => n + 1);
          try {
            executedCommands.push({ target, command, input });
            if (archiveGate) {
              await archiveGate.promise;
            }
            if (archiveError) {
              throw archiveError;
            }
            return undefined as never;
          } finally {
            setActive((n) => n - 1);
          }
        },
      };
    }) as import('@lody/plugin-sdk/client').ClientHostBindings['useLodyCommand'],
    useLody: () =>
      ({
        sessions: {
          open: (session: import('@lody/plugin-sdk').SessionRef) => {
            openedSessions.push(session);
          },
        },
        ui: {
          toast: (message: string) => {
            toasts.push(message);
          },
        },
      }) as never,
  } satisfies import('@lody/plugin-sdk/client').ClientHostBindings;

  const makeSessionRef = (sessionId: string): import('@lody/plugin-sdk').SessionRef =>
    ({
      workspaceId,
      machineId,
      projectId,
      sessionId,
    }) as import('@lody/plugin-sdk').SessionRef;

  const busyRef = makeSessionRef('sess-busy');
  const waitingRef = makeSessionRef('sess-waiting');
  const idleRef = makeSessionRef('sess-idle');

  const worktreeEntries: readonly import('@lody/plugin-sdk').WorktreeEntry[] = [
    {
      branch: 'feat/query-cache',
      path: '/repo/.worktrees/sess-busy',
      locked: null,
      rootSession: busyRef,
    },
    {
      branch: 'fix/auth-prompt',
      path: '/repo/.worktrees/sess-waiting',
      locked: null,
      rootSession: waitingRef,
    },
    {
      branch: 'main',
      path: '/repo/.worktrees/sess-idle',
      locked: null,
      rootSession: idleRef,
    },
  ];

  const baseSession = {
    machinePresence: 'online' as const,
    isMine: true,
    userId: 'user-1',
    archived: false,
    createdAt: 1_700_000_000_000,
    project,
    isWorktree: true,
  };

  const sessionSummaries: readonly import('@lody/plugin-sdk').SessionSummary[] = [
    {
      ...baseSession,
      session: busyRef,
      title: 'Refactor query cache',
      status: 'busy',
      updatedAt: 1_700_000_003_000,
      branchName: 'feat/query-cache',
      diffStats: { additions: 24, deletions: 5 },
      pullRequests: [
        {
          url: 'https://github.com/LodyAI/lody/pull/108',
          state: 'open',
          draft: false,
          project,
        },
      ],
    },
    {
      ...baseSession,
      session: waitingRef,
      title: 'Fix approval prompt',
      status: 'waiting',
      updatedAt: 1_700_000_002_000,
      branchName: 'fix/auth-prompt',
      unpublishedChanges: true,
      pullRequests: [],
    },
    {
      ...baseSession,
      session: idleRef,
      title: 'Clean up release notes',
      status: 'idle',
      updatedAt: 1_700_000_001_000,
      branchName: 'main',
      failedLatestTurn: true,
      pullRequests: [
        {
          url: 'https://github.com/LodyAI/lody/pull/99',
          state: 'merged',
          draft: false,
          project,
        },
      ],
    },
  ];

  const i18n = createTestI18n();
  const container = dom.window.document.body.appendChild(dom.window.document.createElement('div'));
  const root = createRoot(container);

  const renderPage = async () => {
    await act(async () => {
      root.render(
        withTestI18n(
          createElement(
            ClientHostProvider,
            { value: hostBindings },
            createElement(PageComponent, { workspace, project, params: {} })
          ),
          i18n
        )
      );
    });
  };

  try {
    // 1. Empty repository state renders neutral no-repository alert.
    reads.publish({
      projects: [
        {
          project,
          name: 'Lody',
          hasRepository: false,
        } as import('@lody/plugin-sdk').ProjectSummary,
      ],
      machines: [
        {
          machine: { workspaceId, machineId } as import('@lody/plugin-sdk').MachineRef,
          name: 'Dev Box',
          presence: 'online',
          agentConfigs: [],
        },
      ],
      git: async () => ({
        hasRepository: false,
        branch: null,
        baseBranch: null,
        dirty: false,
      }),
      worktrees: [],
      sessions: [],
    });

    await renderPage();
    expect(container.textContent).toContain('This project has no Git repository attached.');

    // 2. Joined session-worktree table rows with locked: null.
    reads.publish({
      projects: [
        {
          project,
          name: 'Lody',
          hasRepository: true,
        } as import('@lody/plugin-sdk').ProjectSummary,
      ],
      machines: [
        {
          machine: { workspaceId, machineId } as import('@lody/plugin-sdk').MachineRef,
          name: 'Dev Box',
          presence: 'online',
          agentConfigs: [],
        },
      ],
      git: async () => ({
        hasRepository: true,
        branch: 'main',
        baseBranch: 'main',
        dirty: false,
      }),
      worktrees: worktreeEntries,
      sessions: sessionSummaries,
    });

    await act(async () => {
      await Promise.resolve();
    });

    // Zero "unknown" lock badges render when locked === null.
    expect(container.textContent?.toLowerCase()).not.toContain('unknown');

    const bodyRows = [...container.querySelectorAll<HTMLTableRowElement>('tbody tr')];
    expect(bodyRows).toHaveLength(3);

    const [busyRow, waitingRow, idleRow] = bodyRows;
    expect(busyRow?.textContent).toContain('feat/query-cache');
    expect(busyRow?.textContent).toContain('Refactor query cache');
    expect(busyRow?.textContent).toContain('Running');
    expect(busyRow?.textContent).toContain('+24 / -5');
    expect(busyRow?.textContent).toContain('PR #108 · Open');
    expect(busyRow?.querySelector('[data-base-branch="true"]')).toBeNull();

    expect(waitingRow?.textContent).toContain('fix/auth-prompt');
    expect(waitingRow?.textContent).toContain('Fix approval prompt');
    expect(waitingRow?.textContent).toContain('Waiting');
    expect(waitingRow?.textContent).toContain('Unpublished');

    expect(idleRow?.textContent).toContain('main');
    expect(idleRow?.textContent).toContain('Clean up release notes');
    expect(idleRow?.textContent).toContain('Idle');
    expect(idleRow?.textContent).toContain('Failed');
    expect(idleRow?.textContent).toContain('PR #99 · Merged');
    expect(idleRow?.querySelector('[data-base-branch="true"]')?.textContent).toBe('main');

    const findButton = (row: HTMLElement | undefined, label: string) =>
      [...(row?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find(
        (btn) => btn.textContent?.trim() === label
      );

    const busyArchive = findButton(busyRow, 'Archive');
    const waitingArchive = findButton(waitingRow, 'Archive');
    const idleArchive = findButton(idleRow, 'Archive');
    const busyOpen = findButton(busyRow, 'Open');

    expect(busyArchive?.disabled).toBe(true);
    expect(waitingArchive?.disabled).toBe(true);
    expect(idleArchive?.disabled).toBe(false);

    await act(async () => {
      busyOpen?.click();
      busyArchive?.click();
      waitingArchive?.click();
    });
    expect(openedSessions).toEqual([busyRef]);
    expect(executedCommands).toHaveLength(0);

    // 3. Clicking Archive on the idle settled worktree invokes lodyCommands.sessionArchive with undefined
    // and holds Archive disabled while in flight.
    archiveGate = Promise.withResolvers<void>();
    await act(async () => {
      idleArchive?.click();
    });
    expect(executedCommands).toEqual([
      {
        target: idleRef,
        command: lodyCommands.sessionArchive,
        input: undefined,
      },
    ]);
    expect(idleArchive?.disabled).toBe(true);

    await act(async () => {
      archiveGate?.resolve();
      await archiveGate?.promise;
    });
    archiveGate = null;
    expect(idleArchive?.disabled).toBe(false);

    // Rejection surfaces via toast without leaving the button stuck disabled.
    archiveError = new Error('Worktree cleanup blocked');
    await act(async () => {
      idleArchive?.click();
    });
    expect(toasts).toEqual(['Worktree cleanup blocked']);
    expect(idleArchive?.disabled).toBe(false);
  } finally {
    await act(async () => {
      root.unmount();
    });
    scope.abort();
    dom.window.close();
    vi.unstubAllGlobals();
  }
});
