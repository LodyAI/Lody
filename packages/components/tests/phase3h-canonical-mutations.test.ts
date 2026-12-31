// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getSessionRoomId,
  type MachineId,
  type ScheduleDraft,
  type SessionId,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';
import { sessionMetaCacheAtom } from '../src/atoms/doc-meta';
import type { WorkspaceRuntime } from '../src/atoms/runtime';
import {
  setCanonicalWorkspaceTransportProvider,
  type CanonicalDataWatchHandle,
  type CanonicalMachineFlockRow,
  type CanonicalViewWatchEvent,
  type CanonicalWorkspaceCommandTransport,
  type CanonicalWorkspaceDataTransport,
} from '../src/providers/canonical-app-server-registry';
import { listStartupAgentConfigsForRuntime } from '../src/providers/create-workspace-runtime';
import { saveScheduledMessage } from '../src/components/schedules/scheduled-message-write';
import { useLocalSessionContinuation } from '../src/components/sessions/use-local-session-continuation';

vi.mock('../src/atoms/machines', async () => {
  const { atom } = await import('jotai');
  const machine = atom({
    protocolCapabilities: { sessionAutomations: 1, remoteAutomationControl: 1 },
  });
  return { getMachineMetaByIdAtomFamily: () => machine };
});

const { toastError, ipcAutomation, mockScheduleSave } = vi.hoisted(() => ({
  toastError: vi.fn(),
  ipcAutomation: vi.fn(),
  mockScheduleSave: vi.fn(),
}));

vi.mock('../src/lib/toast', () => ({ toast: { error: toastError } }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('../src/lib/electron-ipc-client', () => ({
  getIpcServices: () => ({ sessionControl: { automation: ipcAutomation } }),
}));
vi.mock('@lody/shared/schedule-repository', () => ({
  ScheduleRepository: class {
    save(args: unknown) {
      return mockScheduleSave(args);
    }
  },
}));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const WORKSPACE_ID = 'lw_test' as WorkspaceId;
const MACHINE_ID = 'm-1' as MachineId;

function makePromptDraft(overrides?: Partial<ScheduleDraft>): ScheduleDraft {
  return {
    title: 'Daily digest',
    machineId: MACHINE_ID,
    trigger: {
      kind: 'interval',
      anchorAt: new Date(Date.now() + 60_000).toISOString(),
      everyMs: 3_600_000,
    },
    misfirePolicy: { kind: 'run_once' },
    overlapPolicy: 'queue_one',
    retryPolicy: { dispatchMaxAttempts: 5, dispatchMaxAgeMs: 86_400_000 },
    agent: { agentConfigId: 'agent-1' },
    destination: { kind: 'existing_session', sessionId: 'sess-1' },
    prompt: 'Summarize updates',
    ...overrides,
  };
}

function makeRuntime(contentMode: 'plaintext' | 'e2ee' = 'plaintext') {
  const withScheduleStore = vi.fn(async (_id: string, write: () => Promise<unknown>) => write());
  const runtime = {
    workspaceId: WORKSPACE_ID,
    contentMode,
    repo: {},
    withScheduleStore,
    signScheduleDeclaration: undefined,
  } as unknown as WorkspaceRuntime;
  return { runtime, withScheduleStore };
}

function setDataTransport(dataTransport: Partial<CanonicalWorkspaceDataTransport> | null) {
  setCanonicalWorkspaceTransportProvider(
    dataTransport
      ? {
          createHistoryTransport: () => null,
          createWorkspaceDataTransport: () => dataTransport as CanonicalWorkspaceDataTransport,
        }
      : null
  );
}

function setCommandTransport(commandTransport: Partial<CanonicalWorkspaceCommandTransport> | null) {
  setCanonicalWorkspaceTransportProvider(
    commandTransport
      ? {
          createHistoryTransport: () => null,
          createWorkspaceCommandTransport: () =>
            commandTransport as CanonicalWorkspaceCommandTransport,
        }
      : null
  );
}

afterEach(() => {
  setCanonicalWorkspaceTransportProvider(null);
  toastError.mockReset();
  ipcAutomation.mockReset();
  mockScheduleSave.mockReset();
});

describe('Phase 3H: listStartupAgentConfigsForRuntime', () => {
  it('reads agentConfig rows via one-shot watchMachineFlock without calling fallback', async () => {
    const close = vi.fn();
    const watchMachineFlock = vi.fn(
      async (
        machineId: string,
        families: readonly string[] | undefined,
        onEvent: (event: CanonicalViewWatchEvent<CanonicalMachineFlockRow>) => void
      ): Promise<CanonicalDataWatchHandle> => {
        expect(machineId).toBe(MACHINE_ID);
        expect(families).toEqual(['agentConfig']);
        queueMicrotask(() => {
          onEvent({
            kind: 'snapshot',
            revision: 7,
            consistency: 'live',
            items: [
              {
                kind: 'agentConfig',
                id: 'cfg-1',
                machineId: MACHINE_ID,
                name: 'Claude',
                agentType: 'claude',
                cliType: 'builtin',
                modelId: 'claude-sonnet',
                modeId: 'default',
                enabled: true,
                hasAuth: true,
                updatedAtMs: 123,
                revision: 2,
              },
              {
                kind: 'localProject',
                id: 'proj-ignored',
                machineId: MACHINE_ID,
                name: 'Ignore me',
                enabled: true,
                archived: false,
                hasGit: true,
                updatedAtMs: 123,
                revision: 1,
              },
            ],
          });
        });
        return { close };
      }
    );
    setDataTransport({ watchMachineFlock });
    const fallbackToFlock = vi.fn(async () => []);

    const configs = await listStartupAgentConfigsForRuntime({
      workspaceId: WORKSPACE_ID,
      machineId: MACHINE_ID,
      signal: new AbortController().signal,
      fallbackToFlock,
    });

    expect(configs).toEqual([
      {
        id: 'cfg-1',
        machineId: MACHINE_ID,
        name: 'Claude',
        description: undefined,
        agentType: 'claude',
        cliType: 'builtin',
        env: {},
        sessionDefaults: {
          modelId: 'claude-sonnet',
          modeId: 'default',
          configOptionValues: {},
        },
      },
    ]);
    expect(watchMachineFlock).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(fallbackToFlock).not.toHaveBeenCalled();
  });

  it('handles synchronous replace event and closes watch handle', async () => {
    const close = vi.fn();
    setDataTransport({
      watchMachineFlock: async (_machineId, _families, onEvent) => {
        onEvent({
          kind: 'replace',
          revision: 9,
          consistency: 'snapshot',
          items: [
            {
              kind: 'agentConfig',
              id: 'cfg-sync',
              machineId: MACHINE_ID,
              name: 'Codex',
              agentType: 'codex',
              cliType: 'builtin',
              enabled: true,
              hasAuth: false,
              updatedAtMs: 456,
              revision: 3,
            },
          ],
        });
        return { close };
      },
    });
    const fallbackToFlock = vi.fn(async () => []);

    const configs = await listStartupAgentConfigsForRuntime({
      workspaceId: WORKSPACE_ID,
      machineId: MACHINE_ID,
      signal: new AbortController().signal,
      fallbackToFlock,
    });

    expect(configs.map((c) => c.id)).toEqual(['cfg-sync']);
    expect(close).toHaveBeenCalledTimes(1);
    expect(fallbackToFlock).not.toHaveBeenCalled();
  });

  it('falls back to flock only when transport is absent or throws unsupported', async () => {
    const fallbackRow = {
      id: 'cfg-legacy' as const,
      machineId: MACHINE_ID,
      name: 'Legacy',
      description: undefined,
      agentType: 'claude' as const,
      cliType: 'builtin' as const,
      env: {},
    };
    const fallbackToFlock = vi.fn(async () => [fallbackRow]);

    // Absent transport
    setDataTransport(null);
    await expect(
      listStartupAgentConfigsForRuntime({
        workspaceId: WORKSPACE_ID,
        machineId: MACHINE_ID,
        signal: new AbortController().signal,
        fallbackToFlock,
      })
    ).resolves.toEqual([fallbackRow]);
    expect(fallbackToFlock).toHaveBeenCalledTimes(1);

    // Unsupported code
    setDataTransport({
      watchMachineFlock: async () => {
        throw { code: -32601, message: 'Method not found' };
      },
    });
    await expect(
      listStartupAgentConfigsForRuntime({
        workspaceId: WORKSPACE_ID,
        machineId: MACHINE_ID,
        signal: new AbortController().signal,
        fallbackToFlock,
      })
    ).resolves.toEqual([fallbackRow]);
    expect(fallbackToFlock).toHaveBeenCalledTimes(2);
  });

  it('propagates non-unsupported errors and closed-before-snapshot without calling fallback', async () => {
    const fallbackToFlock = vi.fn(async () => []);

    setDataTransport({
      watchMachineFlock: async () => {
        throw { code: -32002, message: 'Unauthorized' };
      },
    });
    await expect(
      listStartupAgentConfigsForRuntime({
        workspaceId: WORKSPACE_ID,
        machineId: MACHINE_ID,
        signal: new AbortController().signal,
        fallbackToFlock,
      })
    ).rejects.toMatchObject({ code: -32002 });
    expect(fallbackToFlock).not.toHaveBeenCalled();

    const close = vi.fn();
    setDataTransport({
      watchMachineFlock: async (_machineId, _families, onEvent) => {
        queueMicrotask(() => onEvent({ kind: 'closed', reason: 'stream dropped' }));
        return { close };
      },
    });
    await expect(
      listStartupAgentConfigsForRuntime({
        workspaceId: WORKSPACE_ID,
        machineId: MACHINE_ID,
        signal: new AbortController().signal,
        fallbackToFlock,
      })
    ).rejects.toThrow('stream dropped');
    expect(close).toHaveBeenCalledTimes(1);
    expect(fallbackToFlock).not.toHaveBeenCalled();
  });

  it('returns [] cleanly on abort before or during watch without calling fallback', async () => {
    const fallbackToFlock = vi.fn(async () => []);
    const watchMachineFlock = vi.fn();
    setDataTransport({ watchMachineFlock });

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      listStartupAgentConfigsForRuntime({
        workspaceId: WORKSPACE_ID,
        machineId: MACHINE_ID,
        signal: preAborted.signal,
        fallbackToFlock,
      })
    ).resolves.toEqual([]);
    expect(watchMachineFlock).not.toHaveBeenCalled();
    expect(fallbackToFlock).not.toHaveBeenCalled();

    const close = vi.fn();
    const controller = new AbortController();
    setDataTransport({
      watchMachineFlock: async () => {
        queueMicrotask(() => controller.abort());
        return { close };
      },
    });
    await expect(
      listStartupAgentConfigsForRuntime({
        workspaceId: WORKSPACE_ID,
        machineId: MACHINE_ID,
        signal: controller.signal,
        fallbackToFlock,
      })
    ).resolves.toEqual([]);
    expect(close).toHaveBeenCalledTimes(1);
    expect(fallbackToFlock).not.toHaveBeenCalled();
  });
});

describe('Phase 3H: saveScheduledMessage canonical cutover', () => {
  it('routes plaintext prompt-only creates through canonical saveSchedule without calling ScheduleRepository', async () => {
    const saveSchedule = vi.fn(async (params) => ({
      scheduleId: params.scheduleId,
      contentRevision: 1,
      activationId: 'act-1',
      saved: true,
    }));
    setCommandTransport({ saveSchedule });
    const { runtime, withScheduleStore } = makeRuntime('plaintext');
    const draft = makePromptDraft();

    const result = await saveScheduledMessage({
      runtime,
      actorId: 'user-1',
      scheduleId: 'sched-1',
      activationId: 'activation-1',
      activityId: 'activity-1',
      draft,
      create: true,
      now: Date.now(),
    });

    expect(result).toEqual({
      scheduleId: 'sched-1',
      contentRevision: 1,
      activationId: 'act-1',
      saved: true,
    });
    expect(saveSchedule).toHaveBeenCalledTimes(1);
    const call = saveSchedule.mock.calls[0]?.[0];
    expect(call).toEqual({
      scheduleId: 'sched-1',
      requestId: 'activity-1',
      draft: {
        title: draft.title,
        machineId: draft.machineId,
        trigger: draft.trigger,
        misfirePolicy: draft.misfirePolicy,
        overlapPolicy: draft.overlapPolicy,
        retryPolicy: draft.retryPolicy,
        agent: draft.agent,
        destination: draft.destination,
        prompt: draft.prompt,
      },
    });
    expect(withScheduleStore).not.toHaveBeenCalled();
    expect(mockScheduleSave).not.toHaveBeenCalled();
  });

  it('propagates non-unsupported canonical errors without falling back to ScheduleRepository', async () => {
    const saveSchedule = vi.fn(async () => {
      throw { code: -32004, message: 'Stale schedule' };
    });
    setCommandTransport({ saveSchedule });
    const { runtime, withScheduleStore } = makeRuntime('plaintext');

    await expect(
      saveScheduledMessage({
        runtime,
        actorId: 'user-1',
        scheduleId: 'sched-1',
        activationId: 'activation-1',
        activityId: 'activity-1',
        draft: makePromptDraft(),
        create: true,
        now: Date.now(),
      })
    ).rejects.toMatchObject({ code: -32004 });
    expect(withScheduleStore).not.toHaveBeenCalled();
    expect(mockScheduleSave).not.toHaveBeenCalled();
  });

  it('falls back to ScheduleRepository on unsupported error', async () => {
    const saveSchedule = vi.fn(async () => {
      throw { code: -32005, data: { code: 'unsupported' } };
    });
    setCommandTransport({ saveSchedule });
    mockScheduleSave.mockResolvedValue({ scheduleId: 'sched-1' });
    const { runtime, withScheduleStore } = makeRuntime('plaintext');

    await expect(
      saveScheduledMessage({
        runtime,
        actorId: 'user-1',
        scheduleId: 'sched-1',
        activationId: 'activation-1',
        activityId: 'activity-1',
        draft: makePromptDraft(),
        create: true,
        now: Date.now(),
      })
    ).resolves.toEqual({ scheduleId: 'sched-1' });
    expect(saveSchedule).toHaveBeenCalledTimes(1);
    expect(withScheduleStore).toHaveBeenCalledTimes(1);
    expect(mockScheduleSave).toHaveBeenCalledTimes(1);
  });

  it('bypasses canonical saveSchedule for message drafts, edits, and e2ee workspaces (NEED_YOU-8)', async () => {
    const saveSchedule = vi.fn();
    setCommandTransport({ saveSchedule });
    mockScheduleSave.mockResolvedValue({ scheduleId: 'legacy' });

    const { runtime: plainRuntime } = makeRuntime('plaintext');
    // One-time draft with message payload
    await saveScheduledMessage({
      runtime: plainRuntime,
      actorId: 'user-1',
      scheduleId: 'sched-msg',
      activationId: 'a',
      activityId: 'b',
      draft: makePromptDraft({
        message: { inputBlocks: [{ type: 'text', text: 'hello' }] },
      }),
      create: true,
      now: Date.now(),
    });
    // Edit without expected revision/activation token
    await saveScheduledMessage({
      runtime: plainRuntime,
      actorId: 'user-1',
      scheduleId: 'sched-edit',
      activationId: 'a',
      activityId: 'b',
      draft: makePromptDraft(),
      create: false,
      now: Date.now(),
    });
    // E2EE workspace requires host-signed declarations
    const { runtime: e2eeRuntime } = makeRuntime('e2ee');
    await saveScheduledMessage({
      runtime: e2eeRuntime,
      actorId: 'user-1',
      scheduleId: 'sched-e2ee',
      activationId: 'a',
      activityId: 'b',
      draft: makePromptDraft(),
      create: true,
      now: Date.now(),
    });

    expect(saveSchedule).not.toHaveBeenCalled();
    expect(mockScheduleSave).toHaveBeenCalledTimes(3);
  });
});

describe('Phase 3H: useLocalSessionContinuation canonical cutover', () => {
  const target = { workspaceId: WORKSPACE_ID, machineId: MACHINE_ID, sessionId: 'sess-1' };
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let store: ReturnType<typeof createStore>;

  const renderWithSessionBackend = async (
    View: () => ReturnType<typeof createElement> | null,
    historyBackend: SessionMeta['historyBackend'] = 'roost'
  ) => {
    store = createStore();
    store.set(sessionMetaCacheAtom, {
      [getSessionRoomId(target.sessionId as SessionId)]: {
        id: target.sessionId as SessionId,
        ...(historyBackend !== undefined ? { historyBackend } : {}),
      } as SessionMeta,
    });
    await act(async () => root.render(createElement(Provider, { store }, createElement(View))));
  };

  beforeEach(() => {
    container = document.createElement('div');
    root = createRoot(container);
    ipcAutomation.mockImplementation(async ({ command }) => {
      if (command.type === 'list') {
        return {
          type: 'list',
          waits: [{ id: 'wait-1', state: 'waiting', nextCheckAt: Date.now() + 60_000 }],
        };
      }
      if (command.type === 'settings') {
        return {
          type: 'settings',
          settings: {
            recoverCapacity: false,
            archiveAfterMerge: false,
            compactWhenIdle: false,
            autoDeliver: { fixCi: true, resolveConflicts: false, merge: false },
          },
        };
      }
      return {
        type: command.type === 'cancel' ? 'cancel' : 'settings',
        settings: command.settings,
      };
    });
  });

  afterEach(() => {
    act(() => root.unmount());
  });

  it('routes recoverCapacity, archiveAfterMerge, and cancel through canonical transport and preserves sibling settings', async () => {
    const configureAutomation = vi.fn(async (params) => ({
      sessionId: params.sessionId,
      optionKey: params.optionKey,
      revision: 2,
    }));
    const cancelAutomation = vi.fn(async (params) => ({
      waitId: params.waitId,
      canceled: true,
    }));
    setCommandTransport({ configureAutomation, cancelAutomation });

    let latest!: ReturnType<typeof useLocalSessionContinuation>;
    function View() {
      latest = useLocalSessionContinuation(target, true);
      return createElement('output', null, JSON.stringify(latest.value));
    }
    await renderWithSessionBackend(View, 'roost');

    let ok1 = false;
    let ok2 = false;
    await act(async () => {
      ok1 = await latest.setTweak('recoverCapacity', true);
      ok2 = await latest.setTweak('archiveAfterMerge', true);
    });
    expect(ok1).toBe(true);
    expect(ok2).toBe(true);
    expect(configureAutomation).toHaveBeenNthCalledWith(1, {
      sessionId: 'sess-1',
      optionKey: 'recoverCapacity',
      value: true,
    });
    expect(configureAutomation).toHaveBeenNthCalledWith(2, {
      sessionId: 'sess-1',
      optionKey: 'archiveAfterMerge',
      value: true,
    });
    expect(latest.value).toEqual({
      recoverCapacity: true,
      archiveAfterMerge: true,
      compactWhenIdle: false,
      autoDeliver: true,
    });
    expect(latest.autoDeliverOptions).toEqual({
      fixCi: true,
      resolveConflicts: false,
      merge: false,
    });

    await act(async () => {
      latest.cancel('wait-1');
    });
    expect(cancelAutomation).toHaveBeenCalledWith({ waitId: 'wait-1', sessionId: 'sess-1' });
    expect(
      ipcAutomation.mock.calls.filter(
        ([req]) => req.command.type === 'configure' || req.command.type === 'cancel'
      )
    ).toHaveLength(0);
  });

  it('bypasses canonical configureAutomation for non-boolean options like autoDeliver', async () => {
    const configureAutomation = vi.fn();
    setCommandTransport({ configureAutomation });

    let latest!: ReturnType<typeof useLocalSessionContinuation>;
    function View() {
      latest = useLocalSessionContinuation(target, true);
      return null;
    }
    await renderWithSessionBackend(View, 'roost');

    await act(async () => {
      expect(await latest.setAutoDeliver(false)).toBe(true);
    });
    expect(configureAutomation).not.toHaveBeenCalled();
    expect(ipcAutomation.mock.calls.some(([req]) => req.command.type === 'configure')).toBe(true);
  });

  it('propagates non-unsupported canonical errors without falling back to legacy IPC', async () => {
    const configureAutomation = vi.fn(async () => {
      throw { code: -32002, message: 'Unauthorized' };
    });
    const cancelAutomation = vi.fn(async () => {
      throw { code: -32004, message: 'Stale wait' };
    });
    setCommandTransport({ configureAutomation, cancelAutomation });

    let latest!: ReturnType<typeof useLocalSessionContinuation>;
    function View() {
      latest = useLocalSessionContinuation(target, true);
      return null;
    }
    await renderWithSessionBackend(View, 'roost');

    let ok = true;
    await act(async () => {
      ok = await latest.setTweak('recoverCapacity', true);
    });
    expect(ok).toBe(false);
    expect(toastError).toHaveBeenCalledWith('sessions.continuation.settingsUnknown');

    await act(async () => {
      latest.cancel('wait-1');
    });
    expect(toastError).toHaveBeenCalledWith('sessions.continuation.cancelUnknown');
    expect(
      ipcAutomation.mock.calls.filter(
        ([req]) => req.command.type === 'configure' || req.command.type === 'cancel'
      )
    ).toHaveLength(0);
  });

  it('falls back to legacy IPC when canonical transport reports unsupported', async () => {
    const configureAutomation = vi.fn(async () => {
      throw { code: 'unsupported' };
    });
    const cancelAutomation = vi.fn(async () => {
      throw { code: -32601 };
    });
    setCommandTransport({ configureAutomation, cancelAutomation });

    let latest!: ReturnType<typeof useLocalSessionContinuation>;
    function View() {
      latest = useLocalSessionContinuation(target, true);
      return null;
    }
    await renderWithSessionBackend(View, 'roost');

    await act(async () => {
      expect(await latest.setTweak('recoverCapacity', true)).toBe(true);
      latest.cancel('wait-1');
    });
    expect(configureAutomation).toHaveBeenCalledTimes(1);
    expect(cancelAutomation).toHaveBeenCalledTimes(1);
    expect(
      ipcAutomation.mock.calls.filter(([req]) => req.command.type === 'configure')
    ).toHaveLength(1);
    expect(ipcAutomation.mock.calls.filter(([req]) => req.command.type === 'cancel')).toHaveLength(
      1
    );
  });

  it('bypasses Roost-only canonical automation commands for legacy loro sessions', async () => {
    const configureAutomation = vi.fn(async () => {
      throw { code: -32002, message: 'Unauthorized' };
    });
    const cancelAutomation = vi.fn(async () => {
      throw { code: -32002, message: 'Unauthorized' };
    });
    setCommandTransport({ configureAutomation, cancelAutomation });

    let latest!: ReturnType<typeof useLocalSessionContinuation>;
    function View() {
      latest = useLocalSessionContinuation(target, true);
      return null;
    }
    await renderWithSessionBackend(View, 'loro');

    await act(async () => {
      expect(await latest.setTweak('recoverCapacity', true)).toBe(true);
      latest.cancel('wait-1');
    });
    expect(configureAutomation).not.toHaveBeenCalled();
    expect(cancelAutomation).not.toHaveBeenCalled();
    expect(
      ipcAutomation.mock.calls.filter(([req]) => req.command.type === 'configure')
    ).toHaveLength(1);
    expect(ipcAutomation.mock.calls.filter(([req]) => req.command.type === 'cancel')).toHaveLength(
      1
    );
  });
});
