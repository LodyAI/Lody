import { writeProjectAnnotation } from '../src/commands/project-annotation';
import { describe, expect, it, vi } from 'vitest';
import {
  addProjectGroupDirectory,
  EMPTY_PROJECT_GROUP_FORM_VALUE,
} from '../src/lib/project-group-form';
import {
  getMachineFlockDocId,
  machineFlockKeys,
  type LocalProjectControlResponse,
  type LocalProjectMeta,
  type MachineId,
  type WorkspaceId,
} from '@lody/shared';
import type { ElectronCliState } from '@lody/shared';
import {
  enableLocalAgentAndWaitForReady,
  type LocalAgentControlPort,
} from '../src/lib/local-agent-enable';
import {
  LocalAgentDisabledError,
  pickProjectGroupFolder,
  prepareLocalProject,
  registerProjectGroupDirectories,
  renameLocalProject,
  prepareAndWriteLocalProject,
  selectAndWriteLocalProject,
  setLocalProjectStandaloneVisibility,
  writeSelectedLocalProject,
} from '../src/lib/local-project-import';

const workspaceId = 'workspace-1' as WorkspaceId;
const machineId = 'machine-1' as MachineId;
const existing: LocalProjectMeta = {
  githubRepoFullName: 'acme/lody',
  id: 'project-1',
  name: 'lody',
  rootPath: '/repo/lody',
  createdAtMs: 1,
  history: {
    codex: {
      lastListedAt: 2,
      sessions: { external: { acpSessionId: 'external', title: 'Existing session' } },
    },
  },
};
function prepared(alreadyRegistered = false): LocalProjectControlResponse {
  return {
    ok: true,
    type: 'local-project/prepare-add',
    result: {
      localProjectId: 'project-1',
      name: 'lody',
      rootPath: '/repo/lody',
      alreadyRegistered,
      inspection: { isGit: true, repoFullName: 'acme/lody', submodules: [] },
    },
  };
}
function runtimeWithResponse(response = prepared(), initial?: LocalProjectMeta) {
  const rows = new Map<string, unknown>();
  const key = (doc: string, path: readonly string[]) => JSON.stringify([doc, path]);
  const rowKey = key(
    getMachineFlockDocId(workspaceId, machineId),
    machineFlockKeys.localProject('project-1')
  );
  if (initial) rows.set(rowKey, initial);
  return {
    workspaceId,
    rows,
    read: () => rows.get(rowKey) as LocalProjectMeta | undefined,
    requestLocalProjectControl: vi.fn(async (request: { inspect?: boolean; rootPath?: string }) => {
      if (response.ok && response.type === 'local-project/prepare-add' && !request.inspect) {
        const { inspection: _, ...result } = response.result;
        return { ...response, result };
      }
      return response;
    }),
    writer: {
      flockRowPutIfAbsent: vi.fn(async (doc: string, path: readonly string[], value: unknown) => {
        const k = key(doc, path);
        if (rows.has(k)) return { inserted: false, value: rows.get(k) };
        rows.set(k, value);
        return { inserted: true, value };
      }),
      flockRowUpdate: async (
        doc: string,
        path: readonly string[],
        update: (row: unknown) => unknown
      ) => {
        const k = key(doc, path);
        const next = update(rows.get(k));
        if (next === undefined) return false;
        rows.set(k, next);
        return true;
      },
    },
  };
}
const args = { machineId, rootPath: '/repo/lody', timeoutMessage: 'Timed out' };

describe('local project registration and standalone display', () => {
  it('prepares a draft and cancels native selection without writing any registration', async () => {
    const runtime = runtimeWithResponse();
    expect((await prepareLocalProject({ ...args, runtime, inspect: true })).localProjectId).toBe(
      'project-1'
    );
    expect(
      await selectAndWriteLocalProject({
        runtime,
        selectDirectory: async () => null,
        timeoutMessage: 'Timed out',
      })
    ).toBeNull();
    expect(runtime.rows.size).toBe(0);
  });
  it('registers members without a standalone entry, then promotes and reuses the same row', async () => {
    const runtime = runtimeWithResponse();
    await prepareAndWriteLocalProject({
      ...args,
      runtime,
      standaloneVisible: false,
      inspect: true,
    });
    const hidden = runtime.read()!;
    expect(hidden).toMatchObject({
      standaloneVisible: false,
      githubRepoFullName: 'acme/lody',
      rootPath: '/repo/lody',
    });
    runtime.requestLocalProjectControl.mockResolvedValue(prepared(true));
    const result = await prepareAndWriteLocalProject({ ...args, runtime });
    expect(result.status).toBe('added');
    expect(runtime.read()).toEqual({ ...hidden, standaloneVisible: true });
    expect(runtime.rows.size).toBe(1);
    expect((await prepareAndWriteLocalProject({ ...args, runtime })).status).toBe('existing');
  });
  it('renames only the display name and refuses a project that is gone', async () => {
    const runtime = runtimeWithResponse(prepared(true), existing);
    const rename = { runtime, machineId, localProjectId: existing.id, name: 'My app' };
    await renameLocalProject(rename);
    expect(runtime.read()).toEqual({ ...existing, name: 'My app' });
    runtime.rows.clear();
    await expect(renameLocalProject(rename)).rejects.toThrow('unavailable');
    expect(runtime.rows.size).toBe(0);
  });
  it('keeps visible entries visible when added to a group, retaining their history', async () => {
    const runtime = runtimeWithResponse(prepared(false), existing);
    await prepareAndWriteLocalProject({ ...args, runtime, standaloneVisible: false });
    expect(runtime.read()).toEqual(existing);
  });
  it('removes only the standalone entry and can restore it without losing history or identity', async () => {
    const runtime = runtimeWithResponse(prepared(true), existing);
    await setLocalProjectStandaloneVisibility({
      runtime,
      machineId,
      localProjectId: existing.id,
      visible: false,
    });
    expect(runtime.read()).toEqual({ ...existing, standaloneVisible: false });
    await prepareAndWriteLocalProject({ ...args, runtime });
    expect(runtime.read()).toEqual({ ...existing, standaloneVisible: true });
  });
  it('rejects a retargeted path before registration', async () => {
    const runtime = runtimeWithResponse();
    await expect(
      prepareAndWriteLocalProject({ ...args, runtime, expectedLocalProjectId: 'different' })
    ).rejects.toThrow('selected folder changed');
    expect(runtime.rows.size).toBe(0);
  });
  it('does not replace a remote registration whose local row has not arrived', async () => {
    const runtime = runtimeWithResponse(prepared(true));
    await expect(prepareAndWriteLocalProject({ ...args, runtime })).rejects.toThrow('unavailable');
    expect(runtime.rows.size).toBe(0);
  });
  it('keeps partial registrations reusable after failure and only finishes when all folders pass', async () => {
    const runtime = runtimeWithResponse();
    const inspection = { isGit: false, submodules: [] };
    const first = addProjectGroupDirectory(EMPTY_PROJECT_GROUP_FORM_VALUE, {
      machineId,
      localProjectId: 'project-1',
      name: 'one',
      rootPath: '/one',
      inspection,
    });
    const value = addProjectGroupDirectory(first, {
      machineId,
      localProjectId: 'project-2',
      name: 'two',
      rootPath: '/two',
      inspection,
    });
    let unavailable = true;
    runtime.requestLocalProjectControl.mockImplementation(async (request) => {
      if (request.rootPath === '/two' && unavailable) throw new Error('Unavailable');
      return {
        ok: true,
        type: 'local-project/prepare-add',
        result: {
          localProjectId: request.rootPath === '/one' ? 'project-1' : 'project-2',
          name: request.rootPath!,
          rootPath: request.rootPath!,
          alreadyRegistered: false,
          inspection,
        },
      };
    });
    const save = () =>
      registerProjectGroupDirectories({
        runtime,
        members: value.members,
        timeoutMessage: 'Timed out',
        changedMessage: 'Changed',
      });
    await expect(save()).rejects.toThrow('Unavailable');
    expect(runtime.rows.size).toBe(1);
    const original = runtime.read();
    unavailable = false;
    await save();
    expect(runtime.rows.size).toBe(2);
    expect(runtime.read()).toEqual(original);
    expect(runtime.read()?.standaloneVisible).toBe(false);
  });

  it('rejects a changed repository identity before publishing its registration', async () => {
    const runtime = runtimeWithResponse();
    await expect(
      prepareAndWriteLocalProject({
        ...args,
        runtime,
        inspect: true,
        expectedInspection: { isGit: false, submodules: [] },
      })
    ).rejects.toThrow('selected folder changed');
    expect(runtime.rows.size).toBe(0);
  });
  it('registers a picked folder hidden on an older daemon that cannot inspect it', async () => {
    // An older daemon answers prepare-add without an inspection.
    const runtime = runtimeWithResponse();
    const picked = await pickProjectGroupFolder({
      ...args,
      runtime,
      canInspect: false,
      updateRequiredMessage: 'Update Lody',
    });
    expect(picked).toMatchObject({ kind: 'registered', localProjectId: 'project-1' });
    expect(runtime.read()).toMatchObject({ id: 'project-1', standaloneVisible: false });
  });
});

function cliState(patch: Partial<ElectronCliState> = {}): ElectronCliState {
  return {
    phase: 'stopped',
    desiredState: 'stopped',
    localAgentEnabled: false,
    updatedAtMs: 0,
    preventSleepEnabled: false,
    ...patch,
  };
}
const readyState = cliState({
  phase: 'running',
  desiredState: 'running',
  localAgentEnabled: true,
  startupStage: 'ready',
  runtime: { phase: 'running', machineId, pid: 1, updatedAtMs: 0, issues: [] } as never,
});

/** A desktop whose Run local agent switch is off until `setEnabled` is called. */
function fakeLocalAgent(options: { toggle?: { ok: boolean; enabled?: boolean } } = {}) {
  let state = cliState();
  const listeners = new Set<(next: ElectronCliState) => void>();
  let timer: { callback: () => void; delayMs: number } | null = null;
  const port: LocalAgentControlPort = {
    setEnabled: async () => {
      const toggle = options.toggle ?? { ok: true, enabled: true };
      if (toggle.ok && toggle.enabled !== false) {
        state = cliState({ phase: 'starting', desiredState: 'running', localAgentEnabled: true });
      }
      return toggle;
    },
    getState: async () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setTimer: (callback, delayMs) => {
      timer = { callback, delayMs };
      return () => {
        timer = null;
      };
    },
  };
  return {
    port,
    push: (next: ElectronCliState) => {
      state = next;
      for (const listener of [...listeners]) listener(next);
    },
    expire: () => timer?.callback(),
    get armedTimeoutMs() {
      return timer?.delayMs ?? null;
    },
    get listenerCount() {
      return listeners.size;
    },
  };
}
const settledNow = async () => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};

describe('adding a folder while Run local agent is off', () => {
  const disabledSelection = async () => ({
    errorCode: 'local_agent_disabled',
    message: 'The local agent is turned off.',
    rootPath: '/repo/lody',
  });

  it('keeps the chosen folder, turns the agent on, and registers it once the agent is ready', async () => {
    const runtime = runtimeWithResponse();
    const error = await selectAndWriteLocalProject({
      runtime,
      selectDirectory: disabledSelection,
      timeoutMessage: 'Timed out',
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(LocalAgentDisabledError);
    expect(error).toMatchObject({ code: 'local_agent_disabled', rootPath: '/repo/lody' });
    expect(runtime.rows.size).toBe(0);

    const agent = fakeLocalAgent();
    const waiting = enableLocalAgentAndWaitForReady(agent.port, { timeoutMs: 5_000 });
    await settledNow();
    // Enabled but still starting: not ready yet, and the wait stays bounded.
    expect(agent.armedTimeoutMs).toBe(5_000);
    agent.push(cliState({ phase: 'running', localAgentEnabled: true, startupStage: 'auth' }));
    await settledNow();
    agent.push(readyState);
    const result = await waiting;
    expect(result).toEqual({ ok: true, machineId });
    expect(agent.listenerCount).toBe(0);
    expect(agent.armedTimeoutMs).toBeNull();

    if (!result.ok) throw new Error('unreachable');
    await writeSelectedLocalProject({
      runtime,
      machineId: result.machineId,
      rootPath: (error as LocalAgentDisabledError).rootPath,
      timeoutMessage: 'Timed out',
    });
    expect(runtime.read()).toMatchObject({ id: 'project-1', rootPath: '/repo/lody' });
  });

  it('does not treat a ready snapshot from before the switch as the agent being up', async () => {
    const agent = fakeLocalAgent();
    const waiting = enableLocalAgentAndWaitForReady(agent.port, { timeoutMs: 5_000 });
    agent.push({ ...readyState, localAgentEnabled: false });
    agent.expire();
    await expect(waiting).resolves.toEqual({ ok: false, reason: 'timeout' });
    expect(agent.listenerCount).toBe(0);
  });

  it('reports a start that fails instead of waiting out the timeout', async () => {
    const agent = fakeLocalAgent();
    const waiting = enableLocalAgentAndWaitForReady(agent.port, { timeoutMs: 5_000 });
    await settledNow();
    // An offline phase that is scheduling a retry is still on its way up.
    agent.push(cliState({ phase: 'offline', localAgentEnabled: true, retryInMs: 1_000 }));
    await settledNow();
    agent.push(
      cliState({ phase: 'fatal', localAgentEnabled: true, message: 'Host refused this desktop' })
    );
    await expect(waiting).resolves.toEqual({
      ok: false,
      reason: 'failed',
      message: 'Host refused this desktop',
    });
    expect(agent.armedTimeoutMs).toBeNull();
  });

  it('reports a switch that did not turn on', async () => {
    const agent = fakeLocalAgent({ toggle: { ok: false, enabled: false } });
    await expect(
      enableLocalAgentAndWaitForReady(agent.port, { timeoutMs: 5_000 })
    ).resolves.toEqual({ ok: false, reason: 'toggle_failed' });
    expect(agent.listenerCount).toBe(0);
    expect(agent.armedTimeoutMs).toBeNull();
  });

  it('surfaces other folder selection errors as plain failures', async () => {
    const runtime = runtimeWithResponse();
    await expect(
      selectAndWriteLocalProject({
        runtime,
        selectDirectory: async () => ({
          errorCode: 'daemon_unavailable',
          message: 'The local agent is not running yet. Try again in a moment.',
          rootPath: '/repo/lody',
        }),
        timeoutMessage: 'Timed out',
      })
    ).rejects.not.toBeInstanceOf(LocalAgentDisabledError);
    expect(runtime.rows.size).toBe(0);
  });
});

describe('internal extension project annotations', () => {
  it('merges the live project row and refuses writes after authority is revoked', async () => {
    const runtime = runtimeWithResponse(prepared(), existing);
    await writeProjectAnnotation(
      runtime,
      machineId,
      existing.id,
      'one',
      { value: 'first' },
      () => {}
    );
    await writeProjectAnnotation(
      runtime,
      machineId,
      existing.id,
      'two',
      { value: 'second' },
      () => {}
    );
    expect(runtime.read()).toEqual({ ...existing, annotations: { one: 'first', two: 'second' } });
    await expect(
      writeProjectAnnotation(runtime, machineId, existing.id, 'one', { value: 'forbidden' }, () => {
        throw Error('Authority revoked');
      })
    ).rejects.toThrow('Authority revoked');
    expect(runtime.read()?.annotations).toEqual({ one: 'first', two: 'second' });
  });

  it('does not recreate a deleted project', async () => {
    const runtime = runtimeWithResponse();
    await expect(
      writeProjectAnnotation(runtime, machineId, existing.id, 'one', { value: 'x' }, () => {})
    ).rejects.toThrow('Project unavailable');
    expect(runtime.read()).toBeUndefined();
  });
});
