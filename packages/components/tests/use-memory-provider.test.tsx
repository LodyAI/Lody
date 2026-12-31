// @vitest-environment jsdom
import { QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { MachineId, MemoryProviderResponse } from '@lody/shared';
const state = vi.hoisted(() => ({ runtime: {} as unknown }));
vi.mock('jotai', () => ({ useAtomValue: () => state.runtime }));
vi.mock('@/atoms/runtime', () => ({ activeWorkspaceRuntimeAtom: {} }));
import { useMemoryProvider } from '../src/hooks/use-memory-provider';
import { createLodyQueryClient } from '../src/lib/query-client';

const roots: ReturnType<typeof createRoot>[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
});

it('discards a late reply after switching machines and refreshes the selected machine after creation', async () => {
  const pending = new Map<string, (value: MemoryProviderResponse) => void>();
  state.runtime = {
    requestMemoryProvider: (machineId: string) =>
      new Promise<MemoryProviderResponse>((resolve) => pending.set(machineId, resolve)),
  };
  let snapshot: ReturnType<typeof useMemoryProvider> | undefined;
  function Harness({ machine }: { machine: string }) {
    snapshot = useMemoryProvider(machine as MachineId, 'nowledge-mem', true);
    return null;
  }
  const root = createRoot(document.createElement('div'));
  roots.push(root);
  await act(async () => root.render(<Harness machine="a" />));
  await act(async () => root.render(<Harness machine="b" />));
  const result = (id: string): MemoryProviderResponse => ({
    type: 'machine/memory',
    status: 'ready',
    memories: [{ id, name: id }],
  });
  await act(async () => pending.get('a')?.(result('old')));
  expect(snapshot?.result).toBeUndefined();
  expect(snapshot?.busy).toBe(true);
  await act(async () => pending.get('b')?.(result('current')));
  expect(snapshot?.result?.memories.map((value) => value.id)).toEqual(['current']);
  let creation: Promise<MemoryProviderResponse | undefined> | undefined;
  await act(async () => {
    creation = snapshot?.create({ id: 'created', name: 'Created' });
  });
  await act(async () => {
    pending.get('b')?.(result('created'));
    await creation;
  });
  expect(snapshot?.result?.memories.map((value) => value.id)).toEqual(['created']);
});

it('automatically detects removed identities and does not interrupt enrollment with background refresh', async () => {
  vi.useFakeTimers();
  const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  let identities = [{ id: 'reviewer', name: 'Reviewer' }];
  let completeCreation!: (value: MemoryProviderResponse) => void;
  state.runtime = {
    requestMemoryProvider: async (_machine: string, request: { action: string }) => {
      if (request.action === 'create')
        return new Promise<MemoryProviderResponse>((resolve) => {
          completeCreation = resolve;
        });
      return { type: 'machine/memory', status: 'ready', memories: identities };
    },
  };
  let snapshot: ReturnType<typeof useMemoryProvider>;
  function Harness() {
    snapshot = useMemoryProvider('a' as MachineId, 'nowledge-mem', true);
    return null;
  }
  const root = createRoot(document.createElement('div'));
  roots.push(root);
  try {
    await act(async () => root.render(<Harness />));
    expect(snapshot!.result?.memories).toEqual(identities);
    identities = [];
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(snapshot!.result?.memories).toEqual([]);
    let pending: Promise<MemoryProviderResponse | undefined>;
    await act(async () => {
      pending = snapshot!.create({ id: 'new', name: 'New' });
    });
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    await act(async () =>
      completeCreation({
        type: 'machine/memory',
        status: 'ready',
        memories: [{ id: 'new', name: 'New' }],
      })
    );
    expect((await pending!)?.memories).toEqual([{ id: 'new', name: 'New' }]);
    expect(snapshot!.result?.memories).toEqual([{ id: 'new', name: 'New' }]);
  } finally {
    await act(async () => root.unmount());
    roots.splice(roots.indexOf(root), 1);
    visible.mockRestore();
    vi.useRealTimers();
  }
});

/** A daemon whose `install` answers only when the test lets it. */
function holdInstall() {
  let answerInstall!: (value: MemoryProviderResponse) => void;
  const install = new Promise<MemoryProviderResponse>((resolve) => {
    answerInstall = resolve;
  });
  const reply = (overrides: Partial<MemoryProviderResponse> = {}): MemoryProviderResponse => ({
    type: 'machine/memory',
    status: 'not_installed',
    memories: [],
    ...overrides,
  });
  state.runtime = {
    requestMemoryProvider: async (_machine: string, request: { action: string }) => {
      if (request.action === 'install') return install;
      if (request.action === 'installPoll')
        return reply({ install: { status: 'running', step: 'runtime' } });
      return reply();
    },
  };
  return { answerInstall, reply };
}

it('hands a slow install its own reply even after a poll overtook it', async () => {
  // The install card polls while the click is still out. The poll used to
  // claim the latest slot, so the click came back empty and read as failed
  // while the machine was still installing.
  const { answerInstall, reply } = holdInstall();
  let snapshot: ReturnType<typeof useMemoryProvider> | undefined;
  function Harness() {
    snapshot = useMemoryProvider('a' as MachineId, 'everme', true);
    return null;
  }
  const root = createRoot(document.createElement('div'));
  roots.push(root);
  await act(async () => root.render(<Harness />));
  const click = snapshot!.install();
  await act(async () => {
    await snapshot!.installPoll();
  });
  expect(snapshot?.result?.install).toEqual({ status: 'running', step: 'runtime' });
  await act(async () => {
    answerInstall(reply({ install: { status: 'running', step: 'provider' } }));
    await click;
  });
  expect((await click)?.install).toEqual({ status: 'running', step: 'provider' });
  // The page keeps showing the newer of the two replies.
  expect(snapshot?.result?.install).toEqual({ status: 'running', step: 'runtime' });
});

it('drops a reply that lands after the hook moved to another provider', async () => {
  const { answerInstall, reply } = holdInstall();
  let snapshot: ReturnType<typeof useMemoryProvider> | undefined;
  function Harness({ provider }: { provider: string }) {
    snapshot = useMemoryProvider('a' as MachineId, provider, true);
    return null;
  }
  const root = createRoot(document.createElement('div'));
  roots.push(root);
  await act(async () => root.render(<Harness provider="everme" />));
  const click = snapshot!.install();
  await act(async () => root.render(<Harness provider="nowledge-mem" />));
  await act(async () => {
    answerInstall(reply({ install: { status: 'done' } }));
    await click;
  });
  expect(await click).toBeUndefined();
  expect(snapshot?.result?.install).toBeUndefined();
});

it('asks for a fresh read only when the refresh button was clicked', async () => {
  const requests: unknown[] = [];
  state.runtime = {
    requestMemoryProvider: async (_machine: string, request: unknown) => {
      requests.push(request);
      return { type: 'machine/memory', status: 'ready', memories: [] };
    },
  };
  function Harness({ token, enabled }: { token: number; enabled: boolean }) {
    useMemoryProvider('a' as MachineId, 'powercontext', enabled, token);
    return null;
  }
  const root = createRoot(document.createElement('div'));
  roots.push(root);
  await act(async () => root.render(<Harness token={0} enabled />));
  await act(async () => root.render(<Harness token={1} enabled />));
  await act(async () => root.render(<Harness token={1} enabled={false} />));
  await act(async () => root.render(<Harness token={1} enabled />));
  expect(requests).toEqual([
    { action: 'list', providerId: 'powercontext' },
    { action: 'list', providerId: 'powercontext', fresh: true },
    { action: 'list', providerId: 'powercontext' },
  ]);
});

it('reuses cached memory provider state across remounts and issues one RPC when first enabled', async () => {
  const requests: unknown[] = [];
  state.runtime = {
    workspaceId: 'ws-1',
    requestMemoryProvider: async (_machine: string, request: unknown) => {
      requests.push(request);
      return {
        type: 'machine/memory',
        status: 'ready',
        memories: [{ id: 'primary', name: 'Primary' }],
      };
    },
  };
  let snapshot: ReturnType<typeof useMemoryProvider> | undefined;
  function Harness({ enabled }: { enabled: boolean }) {
    snapshot = useMemoryProvider('a' as MachineId, 'nowledge-mem', enabled);
    return null;
  }
  const queryClient = createLodyQueryClient();
  const root1 = createRoot(document.createElement('div'));
  roots.push(root1);
  await act(async () =>
    root1.render(
      <QueryClientProvider client={queryClient}>
        <Harness enabled={false} />
      </QueryClientProvider>
    )
  );
  expect(requests).toEqual([]);
  await act(async () =>
    root1.render(
      <QueryClientProvider client={queryClient}>
        <Harness enabled />
      </QueryClientProvider>
    )
  );
  expect(requests).toEqual([{ action: 'list', providerId: 'nowledge-mem' }]);
  expect(snapshot?.result?.memories.map((m) => m.id)).toEqual(['primary']);

  // Unmounting and remounting under the shared QueryClient serves cache immediately with 0 RPCs.
  await act(async () => root1.unmount());
  const root2 = createRoot(document.createElement('div'));
  roots.push(root2);
  await act(async () =>
    root2.render(
      <QueryClientProvider client={queryClient}>
        <Harness enabled />
      </QueryClientProvider>
    )
  );
  expect(requests).toHaveLength(1);
  expect(snapshot?.result?.memories.map((m) => m.id)).toEqual(['primary']);
});

it('scopes command error and busy state per target and invalidates the previous target when disabling during a switch', async () => {
  const listCalls: string[] = [];
  let resolveSlowCommand!: (value: MemoryProviderResponse) => void;
  state.runtime = {
    workspaceId: 'ws-scope',
    requestMemoryProvider: async (machineId: string, request: { action: string }) => {
      if (request.action === 'list') {
        listCalls.push(machineId);
        return {
          type: 'machine/memory',
          status: 'ready',
          memories: [{ id: `mem-${machineId}`, name: `Mem ${machineId}` }],
        };
      }
      if (request.action === 'create') {
        throw new Error('command failed');
      }
      if (request.action === 'install') {
        return new Promise<MemoryProviderResponse>((resolve) => {
          resolveSlowCommand = resolve;
        });
      }
      return { type: 'machine/memory', status: 'ready', memories: [] };
    },
  };

  const rendered: Array<{
    machine: string;
    status: string | undefined;
    busy: boolean;
  }> = [];
  let snapshot: ReturnType<typeof useMemoryProvider> | undefined;
  function Harness({ machine, enabled }: { machine: string; enabled: boolean }) {
    snapshot = useMemoryProvider(machine as MachineId, 'nowledge-mem', enabled);
    rendered.push({
      machine,
      status: snapshot.result?.status,
      busy: snapshot.busy,
    });
    return null;
  }

  const queryClient = createLodyQueryClient();
  const root = createRoot(document.createElement('div'));
  roots.push(root);

  // Warm caches for both machine a and machine b.
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <Harness machine="b" enabled />
      </QueryClientProvider>
    )
  );
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <Harness machine="a" enabled />
      </QueryClientProvider>
    )
  );
  expect(listCalls).toEqual(['b', 'a']);

  // Trigger a command error AND an in-flight command on machine a.
  await act(async () => {
    await snapshot!.create({ id: 'x', name: 'X' });
  });
  expect(snapshot?.result?.status).toBe('error');
  let slowInstall: Promise<MemoryProviderResponse | undefined>;
  await act(async () => {
    slowInstall = snapshot!.install();
  });
  expect(snapshot?.busy).toBe(true);

  // Switch to cached machine b: must NEVER flash `error` or `busy: true` on any render for b.
  rendered.length = 0;
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <Harness machine="b" enabled />
      </QueryClientProvider>
    )
  );
  const bRenders = rendered.filter((entry) => entry.machine === 'b');
  expect(bRenders.length).toBeGreaterThan(0);
  expect(bRenders.every((entry) => entry.status === 'ready' && entry.busy === false)).toBe(true);

  // Disable AND switch from b -> a in the same render: must invalidate b (previous), not a.
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <Harness machine="a" enabled={false} />
      </QueryClientProvider>
    )
  );
  // Re-enabling a uses its still-fresh cache (0 new list RPCs); re-enabling b refetches.
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <Harness machine="a" enabled />
      </QueryClientProvider>
    )
  );
  expect(listCalls).toEqual(['b', 'a']);

  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <Harness machine="b" enabled />
      </QueryClientProvider>
    )
  );
  expect(listCalls).toEqual(['b', 'a', 'b']);

  await act(async () => {
    resolveSlowCommand({ type: 'machine/memory', status: 'ready', memories: [] });
    await slowInstall!;
  });
});
