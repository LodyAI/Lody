// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { createStore, getDefaultStore, Provider } from 'jotai';
import { getMachineMetaByIdAtomFamily } from '../src/atoms/machines';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MachineId } from '@lody/shared';

import { useLocalSessionContinuation } from '../src/components/sessions/use-local-session-continuation';
import { sessionContinuationTarget } from '../src/components/sessions/session-continuation-target';

vi.mock('../src/atoms/machines', async () => {
  const { atom } = await import('jotai');
  const machine = atom({
    protocolCapabilities: { sessionAutomations: 1, remoteAutomationControl: 1 },
  });
  return { getMachineMetaByIdAtomFamily: () => machine };
});
const machineAtom = getMachineMetaByIdAtomFamily() as import('jotai').PrimitiveAtom<{
  protocolCapabilities: Record<string, number>;
} | null>;

const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock('../src/lib/toast', () => ({ toast: { error: toastError } }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
const automation = vi.fn();
vi.mock('../src/lib/electron-ipc-client', () => ({
  getIpcServices: () => ({ sessionControl: { automation } }),
}));
(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const target = { workspaceId: 'workspace', machineId: 'machine', sessionId: 'session' };

describe('local Session continuation', () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let store: ReturnType<typeof createStore>;
  beforeEach(() => {
    container = document.createElement('div');
    root = createRoot(container);
    store = createStore();
    getDefaultStore().set(machineAtom, {
      protocolCapabilities: { sessionAutomations: 1, remoteAutomationControl: 1 },
    });
  });
  afterEach(() => {
    act(() => root.unmount());
    automation.mockReset();
    toastError.mockReset();
    vi.useRealTimers();
  });
  it.each([false, true])(
    'hides unsupported automation without polling (remote=%s), then recovers on upgrade',
    async (remote) => {
      vi.useFakeTimers();
      store.set(machineAtom, { protocolCapabilities: {} });
      let requests = 0;
      const execute = async (command: { type: string }) => {
        requests++;
        return command.type === 'list'
          ? { type: 'list', waits: [] }
          : { type: 'settings', settings: { recoverCapacity: true } };
      };
      automation.mockImplementation(({ command }) => execute(command));
      const runtime = {
        requestSessionAutomationControl: (
          _m: string,
          _s: string,
          _u: string,
          command: { type: string }
        ) => execute(command),
      } as unknown as import('../src/atoms/runtime').WorkspaceRuntime;
      function View() {
        const data = useLocalSessionContinuation(
          remote ? { ...target, remote: { runtime, requesterUserId: 'user' } } : target,
          true
        );
        return (
          <output>
            {JSON.stringify({
              supported: data.supported,
              error: data.error,
              recovery: data.recoveryEnabled,
              views: data.views,
            })}
          </output>
        );
      }
      await act(async () =>
        root.render(
          <Provider store={store}>
            <View />
          </Provider>
        )
      );
      await act(async () => vi.advanceTimersByTimeAsync(60_000));
      expect(container.textContent).toBe(
        '{"supported":false,"error":false,"recovery":null,"views":[]}'
      );
      expect(requests).toBe(0);
      await act(async () =>
        store.set(machineAtom, {
          protocolCapabilities: remote ? { remoteAutomationControl: 1 } : { sessionAutomations: 1 },
        })
      );
      expect(container.textContent).toBe(
        '{"supported":true,"error":false,"recovery":true,"views":[]}'
      );
      await act(async () => store.set(machineAtom, null));
      expect(container.textContent).toBe(
        '{"supported":false,"error":false,"recovery":null,"views":[]}'
      );
      const completed = requests;
      await act(async () => vi.advanceTimersByTimeAsync(60_000));
      expect(requests).toBe(completed);
    }
  );
  it('keeps supported connection failures visible and recovers on retry', async () => {
    vi.useFakeTimers();
    automation.mockRejectedValue(new Error('disconnected'));
    function View() {
      const data = useLocalSessionContinuation(target, true);
      return (
        <output>
          {String(data.error)}:{String(data.recoveryEnabled)}
        </output>
      );
    }
    await act(async () => root.render(<View />));
    expect(container.textContent).toBe('true:null');
    automation.mockImplementation(async ({ command }) =>
      command.type === 'list'
        ? { type: 'list', waits: [] }
        : { type: 'settings', settings: { recoverCapacity: false } }
    );
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(container.textContent).toBe('false:false');
  });
  it('reads and changes a remote Session through its machine owner', async () => {
    const calls: string[] = [];
    const runtime = {
      requestSessionAutomationControl: async (
        machineId: string,
        sessionId: string,
        userId: string,
        command: { type: string }
      ) => {
        calls.push(`${machineId}:${sessionId}:${userId}:${command.type}`);
        return command.type === 'list'
          ? {
              type: 'list',
              waits: [{ id: 'remote-wait', sessionId, state: 'waiting', nextCheckAt: 1 }],
            }
          : command.type === 'settings'
            ? { type: 'settings', settings: { recoverCapacity: false } }
            : { type: 'cancel' };
      },
    } as unknown as import('../src/atoms/runtime').WorkspaceRuntime;
    function View() {
      const data = useLocalSessionContinuation(
        { ...target, remote: { runtime, requesterUserId: 'user' } },
        true
      );
      return (
        <>
          <output>{JSON.stringify(data.views)}</output>
          <button onClick={() => data.cancel('remote-wait')}>Cancel</button>
        </>
      );
    }
    await act(async () => root.render(<View />));
    expect(container.textContent).toContain('remote-wait');
    await act(async () => container.querySelector('button')?.click());
    expect(calls).toContain('machine:session:user:cancel');
    expect(automation).not.toHaveBeenCalled();
  });
  it('retains settings on partial failures only for the same target and recovers independently', async () => {
    vi.useFakeTimers();
    let listFails = false;
    let settingsFail = false;
    automation.mockImplementation(async ({ sessionId, command }) => {
      if (command.type === 'list') {
        if (listFails) throw new Error('list unavailable');
        return { type: 'list', waits: [] };
      }
      if (settingsFail) throw new Error('settings unavailable');
      return { type: 'settings', settings: { recoverCapacity: sessionId === 'session' } };
    });
    function View({ sessionId }: { sessionId: string }) {
      const data = useLocalSessionContinuation({ ...target, sessionId }, true);
      return <output>{`${data.error}:${data.settingsUnavailable}:${data.recoveryEnabled}`}</output>;
    }
    await act(async () => root.render(<View sessionId="session" />));
    expect(container.textContent).toBe('false:false:true');
    settingsFail = true;
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(container.textContent).toBe('false:true:true');
    await act(async () => root.render(<View sessionId="other" />));
    expect(container.textContent).toBe('false:true:null');
    settingsFail = false;
    listFails = true;
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(container.textContent).toBe('true:false:false');
    listFails = false;
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(container.textContent).toBe('false:false:false');
  });
  it.each(['cancel', 'configure'] as const)(
    'reports a failed %s and reconciles the owner state',
    async (operation) => {
      let changed = false;
      automation.mockImplementation(async ({ command }) => {
        if (command.type === 'list')
          return {
            type: 'list',
            waits: changed ? [] : [{ id: 'one', state: 'waiting', nextCheckAt: 1 }],
          };
        if (command.type === 'settings')
          return { type: 'settings', settings: { recoverCapacity: changed } };
        changed = true;
        throw new Error('response lost');
      });
      function View() {
        const data = useLocalSessionContinuation(target, true);
        return (
          <>
            <output>{`${data.views.length}:${data.recoveryEnabled}:${data.error}:${data.settingsUnavailable}`}</output>
            <button
              onClick={() =>
                operation === 'cancel' ? data.cancel('one') : data.setTweak('recoverCapacity', true)
              }
            >
              Change
            </button>
          </>
        );
      }
      await act(async () => root.render(<View />));
      expect(container.querySelector('output')?.textContent).toBe('1:false:false:false');
      await act(async () => container.querySelector('button')?.click());
      expect(toastError).toHaveBeenCalledWith(
        operation === 'cancel'
          ? 'sessions.continuation.cancelUnknown'
          : 'sessions.continuation.settingsUnknown'
      );
      expect(container.querySelector('output')?.textContent).toBe('0:true:false:false');
    }
  );
  it('matches idle compaction defaults from the detected facts when enabled', async () => {
    let settings: Record<string, unknown> = {
      recoverCapacity: false,
      compactWhenIdle: false,
      compactWhenIdleDetection: {
        context: { used: 42_000, size: 200_000 },
        promptCache: { ttlMs: 300_000, warm: true, compactedSince: false },
        nativeCompact: 'supported',
      },
    };
    const configured: unknown[] = [];
    automation.mockImplementation(async ({ command }) => {
      if (command.type === 'list') return { type: 'list', waits: [] };
      if (command.type === 'settings') return { type: 'settings', settings };
      configured.push(command.settings);
      settings = {
        ...settings,
        ...command.settings,
        compactWhenIdleDetection: settings.compactWhenIdleDetection,
      };
      return { type: 'settings', settings };
    });
    let latest!: ReturnType<typeof useLocalSessionContinuation>;
    function View() {
      latest = useLocalSessionContinuation(target, true);
      return (
        <output>
          {JSON.stringify({
            options: latest.compactWhenIdleOptions,
            detection: latest.compactDetection,
          })}
        </output>
      );
    }
    await act(async () => root.render(<View />));
    expect(JSON.parse(container.textContent ?? '{}')).toMatchObject({
      options: null,
      detection: { nativeCompact: 'supported', context: { size: 200_000 } },
    });
    let result!: Promise<boolean>;
    await act(async () => {
      result = latest.setTweak('compactWhenIdle', true);
    });
    await act(async () => {
      expect(await result).toBe(true);
    });
    expect(configured).toEqual([
      { compactWhenIdle: { contextTokens: 160_000, cacheTtlMs: 300_000, leadTimeMs: 60_000 } },
    ]);
    expect(JSON.parse(container.textContent ?? '{}')).toMatchObject({
      options: { contextTokens: 160_000, cacheTtlMs: 300_000, leadTimeMs: 60_000 },
      detection: { nativeCompact: 'supported' },
    });
  });
  it('serializes rapid configure updates instead of dropping them and applies settings immediately', async () => {
    let settings: Record<string, unknown> = { autoDeliver: false };
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const received: unknown[] = [];
    automation.mockImplementation(async ({ command }) => {
      if (command.type === 'list') return { type: 'list', waits: [] };
      if (command.type === 'settings') return { type: 'settings', settings };
      received.push(command.settings);
      if (received.length === 1) await firstBlocked;
      settings = { ...settings, ...command.settings };
      return { type: 'settings', settings };
    });
    let latest!: ReturnType<typeof useLocalSessionContinuation>;
    function View() {
      latest = useLocalSessionContinuation(target, true);
      return <output>{JSON.stringify(latest.autoDeliverOptions)}</output>;
    }
    await act(async () => root.render(<View />));
    expect(container.textContent).toBe('null');

    let firstPromise!: Promise<boolean>;
    let secondPromise!: Promise<boolean>;
    await act(async () => {
      firstPromise = latest.setAutoDeliver({ fixCi: true, resolveConflicts: true, merge: false });
      secondPromise = latest.setAutoDeliver({ fixCi: true, resolveConflicts: true, merge: true });
    });
    await act(async () => {
      releaseFirst();
      expect(await Promise.all([firstPromise, secondPromise])).toEqual([true, true]);
    });
    expect(received).toEqual([
      { autoDeliver: { fixCi: true, resolveConflicts: true, merge: false } },
      { autoDeliver: { fixCi: true, resolveConflicts: true, merge: true } },
    ]);
    expect(container.textContent).toBe('{"fixCi":true,"resolveConflicts":true,"merge":true}');
  });
  it('shows a setting change before the Host answers and rolls it back when it fails', async () => {
    let fail!: () => void;
    automation.mockImplementation(async ({ command }) => {
      if (command.type === 'list') return { type: 'list', waits: [] };
      if (command.type === 'settings')
        return { type: 'settings', settings: { autoDeliver: false } };
      await new Promise<void>((_, reject) => {
        fail = () => reject(new Error('unreachable'));
      });
      return undefined;
    });
    let latest!: ReturnType<typeof useLocalSessionContinuation>;
    function View() {
      latest = useLocalSessionContinuation(target, true, 'Fix login');
      return <output>{String(latest.value?.autoDeliver)}</output>;
    }
    await act(async () => root.render(<View />));
    expect(container.textContent).toBe('false');
    let result!: Promise<boolean>;
    await act(async () => {
      result = latest.setAutoDeliver({ fixCi: true, resolveConflicts: true, merge: true });
    });
    expect(container.textContent).toBe('true');
    await act(async () => {
      fail();
      expect(await result).toBe(false);
    });
    expect(container.textContent).toBe('false');
    expect(toastError).toHaveBeenCalledWith('sessions.continuation.settingsUnknown', {
      description: 'Fix login',
    });
  });
  it('still sends a queued change, and reports its failure, after the user opens another Session', async () => {
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const configured: string[] = [];
    automation.mockImplementation(async ({ sessionId, command }) => {
      if (command.type === 'list') return { type: 'list', waits: [] };
      if (command.type === 'settings')
        return { type: 'settings', settings: { recoverCapacity: false } };
      configured.push(`${sessionId}:${Object.keys(command.settings)[0]}`);
      if (configured.length === 1) await firstBlocked;
      if (command.settings.archiveAfterMerge) throw new Error('unreachable');
      return { type: 'settings', settings: command.settings };
    });
    let latest!: ReturnType<typeof useLocalSessionContinuation>;
    function View({ sessionId }: { sessionId: string }) {
      latest = useLocalSessionContinuation({ ...target, sessionId }, true);
      return <output>{String(latest.recoveryEnabled)}</output>;
    }
    await act(async () => root.render(<View sessionId="session" />));
    await act(async () => {
      void latest.setTweak('recoverCapacity', true);
      void latest.setTweak('archiveAfterMerge', true);
    });
    await act(async () => root.render(<View sessionId="other" />));
    expect(container.textContent).toBe('false');
    // The other Session's own change does not wait behind the first one's request.
    await act(async () => void latest.setTweak('compactWhenIdle', true));
    expect(configured).toEqual(['session:recoverCapacity', 'other:compactWhenIdle']);
    await act(async () => releaseFirst());
    expect(configured).toContain('session:archiveAfterMerge');
    expect(toastError).toHaveBeenCalledTimes(1);
  });
  it('ignores a settings read that started before a confirmed change', async () => {
    let settings: Record<string, unknown> = { recoverCapacity: false };
    let releaseRead: (() => void) | undefined;
    let holdRead = false;
    automation.mockImplementation(async ({ command }) => {
      if (command.type === 'list') return { type: 'list', waits: [] };
      if (command.type === 'settings') {
        const stale = settings;
        if (holdRead) await new Promise<void>((resolve) => (releaseRead = resolve));
        return { type: 'settings', settings: stale };
      }
      settings = { ...settings, ...command.settings };
      return { type: 'settings', settings };
    });
    let latest!: ReturnType<typeof useLocalSessionContinuation>;
    function View() {
      latest = useLocalSessionContinuation(target, true);
      return <output>{String(latest.recoveryEnabled)}</output>;
    }
    await act(async () => root.render(<View />));
    holdRead = true;
    await act(async () => void window.dispatchEvent(new Event('focus')));
    await act(async () => void (await latest.setTweak('recoverCapacity', true)));
    await act(async () => releaseRead?.());
    expect(container.textContent).toBe('true');
  });
});

describe('Session continuation target', () => {
  type WorkspaceRuntime = import('../src/atoms/runtime').WorkspaceRuntime;
  const runtime = (mode: 'plaintext' | 'e2ee' = 'plaintext') =>
    ({ workspaceId: 'workspace', contentMode: mode }) as WorkspaceRuntime;
  const base = {
    runtime: runtime(),
    workspaceId: 'workspace',
    machineId: 'machine',
    sessionId: 'session',
    localMachineId: null,
    lastKnownLocalMachineId: null,
    requesterUserId: 'user',
    hasAutomationProofIssuer: true,
  };
  it('talks to the desktop CLI over local IPC for its own machine', () => {
    expect(
      sessionContinuationTarget({
        ...base,
        runtime: runtime('e2ee'),
        localMachineId: 'machine',
        hasAutomationProofIssuer: false,
        requesterUserId: null,
      })
    ).toEqual({ workspaceId: 'workspace', machineId: 'machine', sessionId: 'session' });
  });
  it('controls another machine remotely, including from a web client with no local machine', () => {
    const clients: Array<{ local: MachineId | null; lastKnown: MachineId | null }> = [
      { local: null, lastKnown: null },
      { local: 'desktop-machine' as MachineId, lastKnown: 'desktop-machine' as MachineId },
    ];
    for (const client of clients) {
      const target = sessionContinuationTarget({
        ...base,
        localMachineId: client.local,
        lastKnownLocalMachineId: client.lastKnown,
      });
      expect(target).toMatchObject({
        workspaceId: 'workspace',
        machineId: 'machine',
        sessionId: 'session',
        remote: { requesterUserId: 'user' },
      });
    }
  });
  it('keeps the desktop machine on local IPC during a CLI outage instead of calling it remote', () => {
    expect(
      sessionContinuationTarget({
        ...base,
        localMachineId: null,
        lastKnownLocalMachineId: 'machine',
      })
    ).toBeNull();
  });
  it('withholds remote control without a cloud proof issuer, a requester, or plaintext RPC', () => {
    expect(sessionContinuationTarget({ ...base, hasAutomationProofIssuer: false })).toBeNull();
    expect(sessionContinuationTarget({ ...base, requesterUserId: null })).toBeNull();
    expect(sessionContinuationTarget({ ...base, requesterUserId: '' })).toBeNull();
    expect(sessionContinuationTarget({ ...base, runtime: runtime('e2ee') })).toBeNull();
  });
});
