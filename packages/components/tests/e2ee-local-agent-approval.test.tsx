// @vitest-environment jsdom
import { getDefaultStore } from 'jotai';
import { localAgentStartAtom } from '../src/atoms/local-agent-start';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { E2eeWorkspaceRuntime } from '@lody/platform';
import {
  E2eeLocalAgentApproval,
  LOCAL_AGENT_RECHECK_DELAYS_MS,
  LOCAL_AGENT_STEP_DEADLINE_MS,
} from '../src/components/e2ee-local-agent-approval';
import { localAgentRunsWorkspace } from '../src/lib/local-agent-runs-workspace';
import type { ElectronCliState } from '@lody/shared';
import type { RemoteMachineStatusV2 } from '@lody/shared/e2ee-remote-pairing';
import { createTestI18n, withTestI18n } from './test-i18n';

const testI18n = createTestI18n({ keyLabels: true });

/** What the composer is told while the offer is on screen. */
const told = () => getDefaultStore().get(localAgentStartAtom);

describe('local encrypted agent approval', () => {
  let root: Root;
  let container: HTMLDivElement;
  let prepared = false;
  let admitted = false;
  let ready = true;
  let admissionFails = false;
  let session: string;
  let hasCredential: boolean;
  let protection: 'file' | 'os-keystore' = 'file';
  let runtime: Pick<
    E2eeWorkspaceRuntime,
    'prepareLocalAgent' | 'admitLocalAgent' | 'status' | 'resetLocalAgent' | 'resetIdentity'
  >;
  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    prepared = admitted = admissionFails = false;
    ready = true;
    protection = 'file';
    session = 'synthetic-session';
    hasCredential = true;
    runtime = {
      status: async () => ({ hasDeviceCredential: hasCredential }) as never,
      prepareLocalAgent: async () => {
        prepared = true;
        return { pairingSessionId: session, protection, admitted };
      },
      admitLocalAgent: async (_workspace: string, approvedSession: string) => {
        if (approvedSession !== session) throw new Error('wrong session');
        if (admissionFails) throw new Error('temporary unavailable');
        admitted = true;
        return { admitted: true, ready };
      },
    };
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  /** What the last render handed over: `undefined` while it is not known yet. */
  let offer: ReactNode;
  const place = (row: ReactNode) => (offer = row);
  const render = (
    enabled: boolean | null = true,
    localAgentRunning: boolean | null = false,
    askNow = false
  ) =>
    act(async () =>
      root.render(
        withTestI18n(
          <E2eeLocalAgentApproval
            workspaceId="workspace"
            workspaceName="Acme"
            runtime={runtime}
            enabled={enabled}
            localAgentRunning={localAgentRunning}
            askNow={askNow}
          >
            {place}
          </E2eeLocalAgentApproval>,
          testI18n
        )
      )
    );
  const click = async (label: string) => {
    const button = [...document.querySelectorAll('button')].find(
      (node) => node.textContent === label
    );
    if (!button) throw new Error(`missing button ${label}`);
    await act(async () => button.click());
  };
  it('offers explicit machine reset after corrupt preparation, then requires new approval', async () => {
    const prepareOriginal = runtime.prepareLocalAgent;
    let broken = true;
    runtime.prepareLocalAgent = async (...args) => {
      if (broken)
        throw new Error(
          "Error invoking remote method 'e2ee:prepareLocalAgent': Error: e2ee_machine_corrupt"
        );
      if (!prepareOriginal) throw new Error('missing fixture preparation');
      return prepareOriginal(...args);
    };
    runtime.resetLocalAgent = async (input) => {
      expect(input.workspaceId).toBe('workspace');
      expect(input.confirm).toBe(true);
      expect(input.resetId).toBeTruthy();
      broken = false;
      session = 'replacement-session';
    };
    await render();
    await click('e2ee.localAgent.enable');
    await click('e2ee.identity.resetMachine');
    expect(broken).toBe(true);
    await click('e2ee.identity.confirm');
    expect(broken).toBe(false);
    expect(admitted).toBe(false);
    await click('e2ee.localAgent.enable');
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain(
      'e2ee.localAgent.confirm'
    );
    expect(admitted).toBe(false);
    await click('e2ee.localAgent.allow');
    expect(admitted).toBe(true);
  });

  it('a desktop status failure offers the desktop identity reset, not machine reset', async () => {
    let desktopReset = false;
    runtime.status = async () => {
      throw new Error("Error invoking remote method 'e2ee:status': Error: e2ee_corrupt");
    };
    runtime.resetIdentity = async () => {
      desktopReset = true;
      return { archive: '/synthetic/archive' };
    };
    runtime.resetLocalAgent = async () => {
      throw new Error('wrong recovery scope');
    };
    await render();
    expect(container.textContent).toContain('e2ee.localAgent.checkFailed');
    expect(container.textContent).toContain('e2ee.identity.resetWorkspace');
    expect(container.textContent).not.toContain('e2ee.identity.resetMachine');
    await click('e2ee.identity.resetWorkspace');
    await click('e2ee.identity.confirm');
    expect(desktopReset).toBe(true);
    expect(admitted).toBe(false);
  });

  it.each([
    ['local-history-recovery-required', 'historyTitle'],
    ['trusted-pin-unavailable', 'pinTitle'],
    ['restart-required', 'restartTitle'],
  ])('maps native %s to its permitted recovery', async (code, title) => {
    let archived = false;
    runtime.status = async () => {
      throw new Error(`Error invoking remote method 'e2ee:status': Error: e2ee_${code}`);
    };
    runtime.resetIdentity = async () => {
      archived = true;
      return { archive: '/synthetic/archive' };
    };
    await render();
    expect(container.textContent).toContain(`e2ee.identity.${title}`);
    expect(archived).toBe(false);
    if (code === 'restart-required') {
      expect(container.textContent).toContain('e2ee.identity.restartHelp');
      expect(container.textContent).not.toContain('e2ee.identity.resetWorkspace');
      expect(container.textContent).not.toContain('e2ee.identity.resetAccount');
    } else {
      await click('e2ee.identity.resetWorkspace');
      expect(archived).toBe(false);
      await click('e2ee.identity.confirm');
      expect(archived).toBe(true);
    }
    expect(admitted).toBe(false);
  });

  it('permission repair offers retry without an identity reset', async () => {
    runtime.prepareLocalAgent = async () => {
      throw new Error('e2ee_machine_permissions');
    };
    await render();
    await click('e2ee.localAgent.enable');
    expect(container.textContent).toContain('e2ee.identity.permissionsHelp');
    expect(container.textContent).not.toContain('e2ee.identity.resetMachine');
  });

  it('does nothing on the ordinary workspace path', async () => {
    await render(false);
    expect(container.textContent).toBe('');
    expect(prepared).toBe(false);
    expect(admitted).toBe(false);
  });
  it('reads a running workspace only from a live local agent', () => {
    const cli = (phase: ElectronCliState['phase']) =>
      ({
        phase,
        desiredState: 'running',
        localAgentEnabled: true,
        updatedAtMs: 0,
        preventSleepEnabled: false,
        runtime: { connectedWorkspaces: [{ id: 'workspace' }] },
      }) as unknown as ElectronCliState;
    expect(localAgentRunsWorkspace(null, 'workspace')).toBeNull();
    expect(localAgentRunsWorkspace(cli('running'), 'workspace')).toBe(true);
    expect(localAgentRunsWorkspace(cli('running'), 'other-workspace')).toBe(false);
    // A stopped or restarting process may still carry its last runtime snapshot.
    expect(localAgentRunsWorkspace(cli('stopped'), 'workspace')).toBe(false);
    expect(localAgentRunsWorkspace(cli('starting'), 'workspace')).toBe(false);
  });
  it('does not offer enablement again when this machine already runs the workspace', async () => {
    // A remount (back to Home, restart, new window) must not forget an earlier enablement.
    await render(true, true);
    expect(container.textContent).toBe('');
    expect(prepared).toBe(false);
  });
  it('waits for the local agent state before offering enablement', async () => {
    // Not "nothing to offer": what is shown next to it has to wait, too.
    await render(null, false);
    expect(offer).toBeUndefined();
    await render(true, null);
    expect(offer).toBeUndefined();
    await render(false, null);
    expect(offer).toBeNull();
    await render(true, false);
    expect(container.textContent).toContain('e2ee.localAgent.enable');
    expect(prepared).toBe(false);
  });
  it('offers enablement again once the local agent stops running the workspace', async () => {
    await render(true, true);
    expect(container.textContent).toBe('');
    await render(true, false);
    expect(container.textContent).toContain('e2ee.localAgent.enable');
  });
  it('settles a waiting approval once the local agent runs the workspace, without preparing again', async () => {
    vi.useFakeTimers();
    try {
      ready = false;
      let preparations = 0;
      const prepareOriginal = runtime.prepareLocalAgent!;
      runtime.prepareLocalAgent = async (...args) => {
        preparations++;
        return prepareOriginal(...args);
      };
      await render();
      await click('e2ee.localAgent.enable');
      await click('e2ee.localAgent.allow');
      expect(container.textContent).toContain('e2ee.localAgent.starting');
      await render(true, true);
      expect(container.textContent).toBe('');
      for (const delay of LOCAL_AGENT_RECHECK_DELAYS_MS)
        await act(async () => vi.advanceTimersByTime(delay));
      expect(preparations).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
  it('hides approval for an old workspace with no local credential', async () => {
    hasCredential = false;
    await render();
    expect(container.textContent).toBe('');
    expect(prepared).toBe(false);
    expect(admitted).toBe(false);
  });
  it('keeps a timed-out preparation pending and retries without granting approval', async () => {
    const prepare = runtime.prepareLocalAgent!;
    runtime.prepareLocalAgent = async () => {
      // Electron prefixes the stable main-process error on invoke rejection.
      throw new Error('Error invoking remote method: Error: e2ee_local_agent_pending');
    };
    await render();
    await click('e2ee.localAgent.enable');
    expect(container.querySelector('[role="status"]')?.textContent).toBe('e2ee.localAgent.pending');
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(admitted).toBe(false);
    runtime.prepareLocalAgent = prepare;
    await render();
    await click('e2ee.lostAccess.retry');
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(admitted).toBe(false);
    await click('e2ee.localAgent.allow');
    expect(admitted).toBe(true);
    expect(container.textContent).toBe('');
  });
  it('asks again when a lost CLI identity starts a new session after approval', async () => {
    vi.useFakeTimers();
    ready = false;
    await render();
    await click('e2ee.localAgent.enable');
    await click('e2ee.localAgent.allow');
    session = 'replacement-session';
    admitted = false;
    await act(async () => vi.advanceTimersByTime(LOCAL_AGENT_RECHECK_DELAYS_MS[0]!));
    expect(admitted).toBe(false);
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain(
      'e2ee.localAgent.keysInFile'
    );
    ready = true;
    await click('e2ee.localAgent.allow');
    expect(admitted).toBe(true);
    expect(container.textContent).toBe('');
  });
  it.each([
    ['file', 'keysInFile', 'keysInSystem'],
    ['os-keystore', 'keysInSystem', 'keysInFile'],
  ] as const)(
    'discloses access and %s protection before admitting',
    async (mode, shown, hidden) => {
      protection = mode;
      await render();
      expect(prepared).toBe(false);
      await click('e2ee.localAgent.enable');
      const confirmation = document.querySelector('[role="alertdialog"]')?.textContent;
      expect(confirmation).toContain('e2ee.localAgent.confirmHelp');
      expect(confirmation).toContain(`e2ee.localAgent.${shown}`);
      expect(confirmation).not.toContain(`e2ee.localAgent.${hidden}`);
      expect(admitted).toBe(false);
      await click('e2ee.localAgent.allow');
      expect(admitted).toBe(true);
      expect(container.textContent).toBe('');
    }
  );
  it('asks by itself during a move, once, and leaves consent to the user', async () => {
    await render(true, null, true);
    expect(prepared).toBe(false);
    await render(true, false, true);
    expect(document.body.textContent).toContain('e2ee.localAgent.confirmHelp');
    expect(admitted).toBe(false);
    await click('common.cancel');
    prepared = false;
    await render(true, null, true);
    await render(true, false, true);
    expect(prepared).toBe(false);
    expect(admitted).toBe(false);
  });

  it('does not ask by itself for a machine that is already admitted', async () => {
    admitted = true;
    await render(true, false, true);
    expect(prepared).toBe(true);
    expect(document.body.textContent).not.toContain('e2ee.localAgent.confirmHelp');
  });

  it('cancels before approval without admitting', async () => {
    await render();
    await click('e2ee.localAgent.enable');
    await click('common.cancel');
    expect(admitted).toBe(false);
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  });
  it('retains a successful admission while waiting and retries activation without asking again', async () => {
    vi.useFakeTimers();
    ready = false;
    await render();
    await click('e2ee.localAgent.enable');
    await click('e2ee.localAgent.allow');
    expect(admitted).toBe(true);
    expect(container.textContent).toContain('e2ee.localAgent.starting');
    // A check that fails is no slow start: it can be retried at once.
    admissionFails = true;
    await act(async () => vi.advanceTimersByTime(LOCAL_AGENT_RECHECK_DELAYS_MS[0]!));
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('e2ee.localAgent.failed');
    await click('e2ee.lostAccess.retry');
    expect(container.textContent).toContain('e2ee.localAgent.stillNot');
    expect(admitted).toBe(true);
    admissionFails = false;
    ready = true;
    await click('e2ee.lostAccess.retry');
    expect(container.textContent).toBe('');
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  });
  it('retries a temporary failure after confirmation without losing the approval session', async () => {
    admissionFails = true;
    await render();
    await click('e2ee.localAgent.enable');
    await click('e2ee.localAgent.allow');
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('e2ee.localAgent.failed');
    expect(admitted).toBe(false);
    admissionFails = false;
    await click('e2ee.lostAccess.retry');
    expect(admitted).toBe(true);
    expect(container.textContent).toBe('');
  });
  it('requires explicit consent for a new session even when the machine was admitted by another frontend', async () => {
    admitted = true;
    await render();
    let activationRequested = false;
    runtime.admitLocalAgent = async () => {
      activationRequested = true;
      return { admitted: true, ready: true };
    };
    await click('e2ee.localAgent.enable');
    expect(activationRequested).toBe(false);
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    await click('e2ee.localAgent.allow');
    expect(activationRequested).toBe(true);
    expect(container.textContent).toBe('');
  });
  it('finishes a slow start on its own after approval, without asking again', async () => {
    vi.useFakeTimers();
    try {
      ready = false;
      await render();
      await click('e2ee.localAgent.enable');
      await click('e2ee.localAgent.allow');
      expect(container.textContent).toContain('e2ee.localAgent.starting');
      ready = true;
      await act(async () => vi.advanceTimersByTime(LOCAL_AGENT_RECHECK_DELAYS_MS[0]!));
      expect(document.querySelector('[role="alertdialog"]')).toBeNull();
      expect(container.textContent).toBe('');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps starting when an automatic check cannot reach the host, but shows a damaged identity', async () => {
    vi.useFakeTimers();
    ready = false;
    await render();
    await click('e2ee.localAgent.enable');
    await click('e2ee.localAgent.allow');
    const { status } = runtime;
    runtime.status = async () => {
      throw new Error(
        "Error invoking remote method 'e2ee:status': Error: e2ee_host_operation_failed"
      );
    };
    await act(async () => vi.advanceTimersByTime(LOCAL_AGENT_RECHECK_DELAYS_MS[0]!));
    expect(container.textContent).toBe('e2ee.localAgent.titlee2ee.localAgent.starting');
    expect(told()).toEqual({ workspaceId: 'workspace', state: 'starting' });
    runtime.status = async () => {
      throw new Error("Error invoking remote method 'e2ee:status': Error: e2ee_corrupt");
    };
    await act(async () => vi.advanceTimersByTime(LOCAL_AGENT_RECHECK_DELAYS_MS[1]!));
    expect(container.textContent).toContain('e2ee.identity.lostTitle');
    runtime.status = status;
    ready = true;
    await click('e2ee.lostAccess.retry');
    expect(container.textContent).toBe('');
  });

  it('moves an unanswered admission to waiting, ignores its late answer, and rejoins it', async () => {
    vi.useFakeTimers();
    try {
      const calls: string[] = [];
      let answer: (value: { admitted: true; ready: boolean }) => void = () => {};
      runtime.admitLocalAgent = (_workspace: string, approvedSession: string) => {
        calls.push(approvedSession);
        return new Promise((resolve) => (answer = resolve));
      };
      await render();
      await click('e2ee.localAgent.enable');
      await click('e2ee.localAgent.allow');
      expect(container.textContent).toContain('e2ee.localAgent.working');
      await act(async () => vi.advanceTimersByTime(LOCAL_AGENT_STEP_DEADLINE_MS));
      // The button is usable again instead of saying "Preparing…" forever.
      expect(container.textContent).toContain('e2ee.lostAccess.retry');
      expect(container.querySelector('[role="status"]')?.textContent).toBe(
        'e2ee.localAgent.pending'
      );
      const stale = answer;
      // The automatic check re-prepares the same, already approved session.
      await act(async () => vi.advanceTimersByTime(LOCAL_AGENT_RECHECK_DELAYS_MS[0]!));
      expect(calls).toEqual(['synthetic-session', 'synthetic-session']);
      expect(document.querySelector('[role="alertdialog"]')).toBeNull();
      // The first attempt answering late cannot decide the newer attempt's result.
      await act(async () => stale({ admitted: true, ready: true }));
      expect(container.textContent).toContain('e2ee.localAgent.working');
      await act(async () => answer({ admitted: true, ready: true }));
      expect(container.textContent).toBe('');
    } finally {
      vi.useRealTimers();
    }
  });

  it('offers no retry while automatic checks remain, then one, and a restart only after it', async () => {
    vi.useFakeTimers();
    try {
      ready = false;
      const starting = 'e2ee.localAgent.titlee2ee.localAgent.starting';
      let admissions = 0;
      const admitOriginal = runtime.admitLocalAgent!;
      runtime.admitLocalAgent = async (...args) => {
        admissions++;
        return admitOriginal(...args);
      };
      await render();
      await click('e2ee.localAgent.enable');
      expect(told()).toBeNull();
      await click('e2ee.localAgent.allow');
      expect(told()).toEqual({ workspaceId: 'workspace', state: 'starting' });
      // A hidden window pauses the checks; nothing is over yet.
      const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
      await act(async () => vi.advanceTimersByTime(10 * LOCAL_AGENT_STEP_DEADLINE_MS));
      expect(admissions).toBe(1);
      expect(container.textContent).toBe(starting);
      visibility.mockReturnValue('visible');
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      for (const delay of LOCAL_AGENT_RECHECK_DELAYS_MS.slice(1)) {
        expect(container.textContent).toBe(starting);
        expect(container.querySelector('button')).toBeNull();
        await act(async () => vi.advanceTimersByTime(delay));
      }
      expect(admissions).toBe(1 + LOCAL_AGENT_RECHECK_DELAYS_MS.length);
      await act(async () => vi.advanceTimersByTime(10 * LOCAL_AGENT_STEP_DEADLINE_MS));
      expect(admissions).toBe(1 + LOCAL_AGENT_RECHECK_DELAYS_MS.length);
      expect(container.textContent).toContain('e2ee.localAgent.late');
      expect(container.textContent).not.toContain('e2ee.localAgent.notStarted');
      expect(told()).toEqual({ workspaceId: 'workspace', state: 'late' });
      await click('e2ee.action.check');
      expect(container.textContent).toContain('e2ee.localAgent.notStarted');
      expect(admissions).toBe(2 + LOCAL_AGENT_RECHECK_DELAYS_MS.length);
      ready = true;
      await click('e2ee.action.check');
      expect(container.textContent).toBe('');
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops an approval when the workspace changes', async () => {
    ready = false;
    await render();
    await click('e2ee.localAgent.enable');
    await click('e2ee.localAgent.allow');
    expect(container.textContent).toContain('e2ee.localAgent.starting');
    admitted = false;
    let admittedOther = false;
    runtime.admitLocalAgent = async () => {
      admittedOther = true;
      return { admitted: true, ready: true };
    };
    await act(async () =>
      root.render(
        withTestI18n(
          <E2eeLocalAgentApproval
            workspaceId="other"
            workspaceName="Other"
            runtime={runtime}
            enabled
            localAgentRunning={false}
          >
            {place}
          </E2eeLocalAgentApproval>,
          testI18n
        )
      )
    );
    expect(container.textContent).toContain('e2ee.localAgent.enable');
    expect(told()).toBeNull();
    await click('e2ee.localAgent.enable');
    // The same pairing session id in another workspace still needs its own consent.
    expect(admittedOther).toBe(false);
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
  });

  it('does not re-open the confirmation dialog when a settled session rotates during slow activation', async () => {
    vi.useFakeTimers();
    try {
      ready = false;
      const admittedSessions: string[] = [];
      runtime.admitLocalAgent = async (_workspace: string, approvedSession: string) => {
        if (approvedSession !== session) throw new Error('wrong session');
        admitted = true;
        admittedSessions.push(approvedSession);
        return { admitted: true, ready };
      };
      await render();
      await click('e2ee.localAgent.enable');
      expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
      await click('e2ee.localAgent.allow');
      expect(document.querySelector('[role="alertdialog"]')).toBeNull();
      expect(container.textContent).toContain('e2ee.localAgent.starting');
      // Main rotates pairingSessionId after settling admission while machine activation finishes.
      session = 'rotated-settled-session';
      ready = true;
      await act(async () => vi.advanceTimersByTime(LOCAL_AGENT_RECHECK_DELAYS_MS[0]!));
      expect(document.querySelector('[role="alertdialog"]')).toBeNull();
      expect(admittedSessions).toEqual(['synthetic-session', 'rotated-settled-session']);
      expect(container.textContent).toBe('');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('remote encrypted machine approval', () => {
  it.each(['lody-ec', 'lody-e2ee-content', null])(
    'only offers the Rust installer with a compatible encrypted workspace grant (%s)',
    async (bucketId) => {
      const { E2eeRemoteMachinePairing } =
        await import('../src/components/pages/e2ee-remote-machine-pairing');
      const { createStore, Provider } = await import('jotai');
      const { developerModeEnabledAtom, rustDaemonBetaEnabledAtom } =
        await import('../src/atoms/settings');
      const store = createStore();
      Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
      const container = document.createElement('div');
      const root = createRoot(container);
      const view = {
        pairingSessionId: '11'.repeat(16),
        status: 'pending' as const,
        material: null,
        location: null,
        expiresAt: Date.now() + 600_000,
        summary: null,
      };
      const runtime = {
        beginRemoteMachinePairing: async () => ({
          ...view,
          command: 'lody machine pair --offer synthetic-command',
          payload: 'synthetic-command',
        }),
        contentStreamsToken: async (workspace: string) => {
          if (!bucketId || workspace !== 'workspace') throw new Error('missing key');
          return {
            bucketId,
            token: 'private-grant',
            gatewayBaseUrl: 'https://example.invalid',
            expiresAt: 1,
            expiresIn: 1,
          };
        },
        inspectRemoteMachinePairing: async () => view,
        approveRemoteMachinePairing: async () => ({ admitted: true as const, ready: false }),
        cancelRemoteMachinePairing: async () => ({ ...view, status: 'cancelled' as const }),
      };
      try {
        store.set(developerModeEnabledAtom, true);
        store.set(rustDaemonBetaEnabledAtom, true);
        await act(async () =>
          root.render(
            withTestI18n(
              <Provider store={store}>
                <E2eeRemoteMachinePairing workspaceId="workspace" runtime={runtime} />
              </Provider>,
              testI18n
            )
          )
        );
        await act(async () => container.querySelector('button')!.click());
        const command = container.querySelector(
          '[aria-label="e2ee.remoteMachine.command"]'
        )?.textContent;
        expect(command).toContain("--e2ee-offer 'synthetic-command'");
        expect(command?.includes("--runtime 'rust'")).toBe(bucketId === 'lody-ec');
        expect(container.textContent?.includes('e2ee.remoteMachine.useTypeScript')).toBe(
          bucketId !== 'lody-ec'
        );
        expect(container.textContent).not.toContain('private-grant');
      } finally {
        await act(async () => root.unmount());
        store.set(rustDaemonBetaEnabledAtom, false);
        store.set(developerModeEnabledAtom, false);
      }
    }
  );

  it('shows the exact summary and file protection before separate approval, then preserves pending installation', async () => {
    const { E2eeRemoteMachinePairing } =
      await import('../src/components/pages/e2ee-remote-machine-pairing');
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const pairingSessionId = '11'.repeat(16),
      summary = Array(8).fill('12345678').join(' ');
    let state: 'pending' | 'claimed' | 'admitted' = 'pending';
    const material = {
      ok: true as const,
      type: 'prepare' as const,
      machineId: 'synthetic-machine',
      pairingSessionId,
      deviceId: '11'.repeat(32),
      signingPublicKey: '22'.repeat(32),
      encryptionPublicKey: '33'.repeat(1216),
      possessionEvidenceHex: '44'.repeat(7200),
      credentialHash: '55'.repeat(32),
      bindingSignature: '66'.repeat(64),
      protection: 'file' as const,
    };
    const view = () => ({
      pairingSessionId,
      summary,
      material,
      status: state,
      expiresAt: Date.now() + 10 * 60_000,
      location: { country: 'CN', city: 'Shanghai' },
    });
    const runtime = {
      beginRemoteMachinePairing: async () => ({
        ...view(),
        command: 'lody machine pair --offer synthetic-command',
        payload: 'synthetic-command',
      }),
      inspectRemoteMachinePairing: async () => view(),
      approveRemoteMachinePairing: async (_workspace: string, session: string, shown: string) => {
        if (session !== pairingSessionId || shown !== summary) throw new Error('evidence changed');
        state = 'admitted';
        return { admitted: true, ready: false };
      },
      cancelRemoteMachinePairing: async () => ({ ...view(), status: 'cancelled' as const }),
    };
    const click = async (key: string) => {
      const button = Array.from(container.querySelectorAll('button')).find(
        (item) => item.textContent === key
      );
      if (!button) throw new Error(`missing ${key}`);
      await act(async () => button.click());
    };
    try {
      await act(async () =>
        root.render(
          withTestI18n(
            <E2eeRemoteMachinePairing workspaceId="workspace" runtime={runtime} />,
            testI18n
          )
        )
      );
      await click('e2ee.remoteMachine.create');
      const shown = () =>
        container.querySelector('[aria-label="e2ee.remoteMachine.command"]')?.textContent;
      // The one-line installer comes first; an existing install pairs with the bare command.
      expect(shown()).toMatch(
        /^curl -fsSL '.+\/install\.sh' \| sh -s -- .*--e2ee-offer 'synthetic-command'$/
      );
      await click('machinePairing.windowsShell');
      expect(shown()).toContain(" -E2eeOffer 'synthetic-command'");
      await click('e2ee.remoteMachine.alreadyInstalled');
      expect(shown()).toBe('lody machine pair --offer synthetic-command');
      state = 'claimed';
      await click('e2ee.remoteMachine.check');
      expect(state).toBe('claimed');
      expect(shown()).toBeUndefined();
      expect(
        container.querySelector('[data-testid="e2ee-remote-machine-summary"]')?.textContent
      ).toBe(summary);
      expect(container.textContent).toContain(summary);
      expect(container.textContent).toContain('e2ee.localAgent.fileProtection');
      await click('e2ee.remoteMachine.allow');
      expect(state).toBe('admitted');
      expect(container.textContent).toContain('e2ee.remoteMachine.status.admitted');
      expect(container.textContent).toContain('e2ee.remoteMachine.resume');
      expect(container.textContent).not.toContain('e2ee.remoteMachine.status.ready');
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it('after another machine used the command, a refused approval shows that reason and removes Allow', async () => {
    const { E2eeRemoteMachinePairing } =
      await import('../src/components/pages/e2ee-remote-machine-pairing');
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const pairingSessionId = '11'.repeat(16),
      summary = Array(8).fill('12345678').join(' ');
    let state: 'claimed' | 'conflict' = 'claimed';
    const material = {
      ok: true as const,
      type: 'prepare' as const,
      machineId: 'synthetic-machine',
      pairingSessionId,
      deviceId: '11'.repeat(32),
      signingPublicKey: '22'.repeat(32),
      encryptionPublicKey: '33'.repeat(1216),
      possessionEvidenceHex: '44'.repeat(7200),
      credentialHash: '55'.repeat(32),
      bindingSignature: '66'.repeat(64),
      protection: 'file' as const,
    };
    const view = () =>
      state === 'claimed'
        ? {
            pairingSessionId,
            summary,
            material,
            status: state,
            expiresAt: Date.now() + 10 * 60_000,
            location: null,
          }
        : {
            pairingSessionId,
            summary: null,
            material,
            status: state,
            noAdmissionReserved: true,
            expiresAt: Date.now() + 10 * 60_000,
            location: null,
          };
    let admitted = false;
    const runtime = {
      beginRemoteMachinePairing: async () => ({
        ...view(),
        command: 'lody machine pair --offer x',
        payload: 'x',
      }),
      inspectRemoteMachinePairing: async () => view(),
      // The host rechecks the session before signing and refuses the cancelled command.
      approveRemoteMachinePairing: async () => {
        if (state !== 'claimed') throw new Error('e2ee_conflict');
        admitted = true;
        return { admitted: true, ready: false };
      },
      cancelRemoteMachinePairing: async () => ({ ...view(), status: 'cancelled' as const }),
    };
    const button = (key: string) =>
      Array.from(container.querySelectorAll('button')).find((item) => item.textContent === key);
    try {
      await act(async () =>
        root.render(
          withTestI18n(
            <E2eeRemoteMachinePairing workspaceId="workspace" runtime={runtime} />,
            testI18n
          )
        )
      );
      await act(async () => button('e2ee.remoteMachine.create')!.click());
      await act(async () => button('e2ee.remoteMachine.check')!.click());
      expect(button('e2ee.remoteMachine.allow')).toBeDefined();
      // A second machine claims the same command before the owner clicks Allow.
      state = 'conflict';
      await act(async () => button('e2ee.remoteMachine.allow')!.click());
      expect(admitted).toBe(false);
      expect(container.querySelector('[role="alert"]')?.textContent).toBe(
        'e2ee.remoteMachine.expiredOrConflict'
      );
      expect(container.textContent).toContain('e2ee.remoteMachine.status.claimedByAnotherMachine');
      expect(button('e2ee.remoteMachine.allow')).toBeUndefined();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it('blocks approval in E2eeRemoteMachinePairing when macVerified is false and shows verified state when true', async () => {
    const { E2eeRemoteMachinePairing } =
      await import('../src/components/pages/e2ee-remote-machine-pairing');
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const pairingSessionId = '33'.repeat(16);
    const summary = Array(8).fill('bbbbbbbb').join(' ');
    const material = {
      ok: true as const,
      version: 2 as const,
      type: 'prepare' as const,
      machineId: 'machine-1',
      pairingSessionId,
      deviceId: '33'.repeat(32),
      possessionEvidenceHex: '44'.repeat(7200),
      credentialHash: '55'.repeat(32),
      bindingSignature: '66'.repeat(64),
      protection: 'file' as const,
    };
    let macVerified = false;
    const runtime = {
      beginRemoteMachinePairing: async () => ({
        pairingSessionId,
        status: 'pending' as const,
        expiresAt: Date.now() + 10 * 60_000,
        material: null,
        location: null,
        command: 'lody machine pair --offer x',
        payload: 'x',
      }),
      inspectRemoteMachinePairing: async () => ({
        pairingSessionId,
        status: 'claimed' as const,
        expiresAt: Date.now() + 10 * 60_000,
        material,
        location: null,
        summary: macVerified ? summary : null,
        macVerified,
      }),
      approveRemoteMachinePairing: async () => ({ admitted: true, ready: true }),
      cancelRemoteMachinePairing: async () => ({
        pairingSessionId,
        status: 'cancelled' as const,
        expiresAt: Date.now() + 10 * 60_000,
        material: null,
        location: null,
      }),
    };
    const button = (key: string) =>
      Array.from(container.querySelectorAll('button')).find((item) => item.textContent === key);
    try {
      await act(async () =>
        root.render(
          withTestI18n(
            <E2eeRemoteMachinePairing workspaceId="workspace" runtime={runtime} />,
            testI18n
          )
        )
      );
      await act(async () => button('e2ee.remoteMachine.create')!.click());
      await act(async () => button('e2ee.remoteMachine.check')!.click());
      expect(button('e2ee.remoteMachine.allow')).toBeUndefined();
      expect(container.querySelector('[role="alert"]')?.textContent).toBe(
        'e2ee.remoteMachine.macInvalid'
      );

      macVerified = true;
      await act(async () => button('e2ee.remoteMachine.check')!.click());
      expect(container.textContent).toContain('e2ee.remoteMachine.macVerified');
      expect(button('e2ee.remoteMachine.allow')).toBeDefined();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  describe('while the pairing view is open', () => {
    const pairingSessionId = '77'.repeat(16);
    const summary = Array(8).fill('cccccccc').join(' ');
    type Status = RemoteMachineStatusV2['status'];
    const lifetimeMs = 10 * 60_000;
    const refreshMs = 2_000;
    const pairingI18n = createTestI18n({ keyLabels: true, exposeValues: true });

    async function openPairing(retained?: { status: Status; hold: Promise<void> }) {
      const { E2eeRemoteMachinePairingDialog } =
        await import('../src/components/pages/e2ee-remote-machine-pairing');
      Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
      vi.useFakeTimers();
      const container = document.createElement('div');
      document.body.append(container);
      const root = createRoot(container);
      const relay = {
        commands: retained ? 1 : 0,
        retired: 0,
        expiresAt: Date.now() + lifetimeMs,
        status: retained?.status ?? 'pending',
        failure: null as Error | null,
        approvalFailure: null as Error | null,
        cancelFailure: null as Error | null,
        hold: retained?.hold ?? null,
        reads: 0,
      };
      const view = (status: Status) => ({
        pairingSessionId,
        status,
        expiresAt: relay.expiresAt,
        location: null,
        material:
          status === 'pending' || status === 'expired'
            ? null
            : {
                ok: true as const,
                version: 2 as const,
                type: 'prepare' as const,
                machineId: 'build-server',
                pairingSessionId,
                deviceId: '33'.repeat(32),
                possessionEvidenceHex: '44'.repeat(7200),
                credentialHash: '55'.repeat(32),
                bindingSignature: '66'.repeat(96),
                protection: 'file' as const,
              },
      });
      const runtime = {
        // Like the host: an unretired command is returned again, never replaced.
        beginRemoteMachinePairing: async () => {
          if (relay.commands === relay.retired) {
            relay.commands += 1;
            relay.expiresAt = Date.now() + lifetimeMs;
            relay.status = 'pending';
          }
          return {
            ...view(relay.status),
            command: `lody machine pair --offer ${relay.commands}`,
            payload: String(relay.commands),
          };
        },
        inspectRemoteMachinePairing: async () => {
          relay.reads += 1;
          const { hold, failure } = relay;
          const answer = view(relay.status);
          relay.hold = null;
          if (hold) await hold;
          if (failure) throw failure;
          return {
            ...answer,
            summary: answer.material ? summary : null,
            macVerified: !!answer.material,
          };
        },
        approveRemoteMachinePairing: async (
          _workspace: string,
          _session: string,
          shown: string
        ) => {
          if (shown !== summary) throw new Error('evidence changed');
          if (relay.approvalFailure) throw relay.approvalFailure;
          relay.status = 'admitted';
          return { admitted: true, ready: false };
        },
        cancelRemoteMachinePairing: async () => {
          if (relay.cancelFailure) throw relay.cancelFailure;
          relay.retired = relay.commands;
          return { ...view('pending'), status: 'cancelled' as const };
        },
      };
      const show = (open: boolean) =>
        act(async () =>
          root.render(
            withTestI18n(
              <E2eeRemoteMachinePairingDialog
                open={open}
                onOpenChange={() => undefined}
                workspaceId="workspace"
                runtime={runtime}
              />,
              pairingI18n
            )
          )
        );
      const button = (key: string) =>
        Array.from(document.querySelectorAll('button')).find((item) => item.textContent === key);
      await show(true);
      await act(async () => button('e2ee.remoteMachine.create')!.click());
      return {
        relay,
        show,
        button,
        status: () => document.querySelector('[role="status"]')?.textContent,
        countdown: () => document.querySelector('[role="timer"]')?.textContent,
        command: () =>
          document.querySelector('[aria-label="e2ee.remoteMachine.command"]')?.textContent,
        alert: () => document.querySelector('[role="alert"]')?.textContent,
        shownSummary: () =>
          document.querySelector('[data-testid="e2ee-remote-machine-summary"]')?.textContent,
        pass: (ms = refreshMs) => act(async () => vi.advanceTimersByTimeAsync(ms)),
        async close() {
          await act(async () => root.unmount());
          container.remove();
          vi.useRealTimers();
        },
      };
    }

    it.each(['ready', 'expired', 'cancelled', 'conflict'] as const)(
      'offers a fresh pairing immediately when begin returns a retained %s command',
      async (status) => {
        const firstRead = Promise.withResolvers<void>();
        const page = await openPairing({ status, hold: firstRead.promise });
        try {
          expect(page.command()).toBeUndefined();
          expect(page.button('e2ee.remoteMachine.copyCommand')).toBeUndefined();
          if (status === 'ready') expect(page.status()).toBe('e2ee.remoteMachine.status.ready');
          const action = status === 'expired' ? 'renew' : 'newCommand';
          await act(async () => page.button(`e2ee.remoteMachine.${action}`)!.click());
          expect(page.command()).toContain("--e2ee-offer '2'");
          expect(page.button('e2ee.remoteMachine.copyCommand')).toBeDefined();
        } finally {
          await act(async () => firstRead.resolve());
          await page.close();
        }
      }
    );

    it.each(['claimed', 'admitting', 'admitted'] as const)(
      'hides a retained %s command and waits for inspection before offering approval',
      async (status) => {
        const firstRead = Promise.withResolvers<void>();
        const page = await openPairing({ status, hold: firstRead.promise });
        const action = status === 'claimed' ? 'allow' : 'resume';
        try {
          expect(page.command()).toBeUndefined();
          expect(page.button('e2ee.remoteMachine.copyCommand')).toBeUndefined();
          expect(page.status()).toBe(`e2ee.remoteMachine.status.${status}`);
          expect(page.button(`e2ee.remoteMachine.${action}`)).toBeUndefined();
          await act(async () => firstRead.resolve());
          expect(page.shownSummary()).toBe(summary);
          expect(page.button(`e2ee.remoteMachine.${action}`)!.disabled).toBe(false);
        } finally {
          await page.close();
        }
      }
    );

    it('says what it waits for and follows the machine to ready, with one click to authorize', async () => {
      const page = await openPairing();
      try {
        expect(page.status()).toBe('e2ee.remoteMachine.status.pending');
        expect(page.button('e2ee.remoteMachine.allow')).toBeUndefined();
        expect(document.querySelector('[aria-label="e2ee.remoteMachine.command"]')).not.toBeNull();
        expect(page.button('e2ee.remoteMachine.copyCommand')).toBeDefined();

        page.relay.status = 'claimed';
        await page.pass();
        expect(page.status()).toBe('e2ee.remoteMachine.status.claimed');
        expect(page.shownSummary()).toBe(summary);
        expect(document.querySelector('[aria-label="e2ee.remoteMachine.command"]')).toBeNull();
        expect(page.button('e2ee.remoteMachine.copyCommand')).toBeUndefined();
        await page.pass(10 * refreshMs);
        expect(page.relay.status).toBe('claimed');

        await act(async () => page.button('e2ee.remoteMachine.allow')!.click());
        expect(page.status()).toBe('e2ee.remoteMachine.status.admitted');
        expect(document.querySelector('[aria-label="e2ee.remoteMachine.command"]')).toBeNull();

        page.relay.status = 'ready';
        await page.pass();
        expect(page.status()).toBe('e2ee.remoteMachine.status.ready');
        const reads = page.relay.reads;
        await page.pass(10 * refreshMs);
        expect(page.relay.reads).toBe(reads);

        page.relay.status = 'pending';
        await act(async () => page.button('e2ee.remoteMachine.newCommand')!.click());
        expect(page.status()).toBe('e2ee.remoteMachine.status.pending');
        expect(document.querySelector('[aria-label="e2ee.remoteMachine.command"]')).not.toBeNull();
      } finally {
        await page.close();
      }
    });

    it('counts down to expiry, then offers a new command in one click', async () => {
      const page = await openPairing();
      try {
        expect(page.countdown()).toContain('10:00');
        await page.pass(61_000);
        expect(page.countdown()).toContain('8:59');

        // Offline at the deadline: this device still knows the command ran out.
        page.relay.failure = new TypeError('Failed to fetch');
        await page.pass(lifetimeMs - 61_000);
        expect(page.status()).toBe('e2ee.remoteMachine.status.expired');
        expect(page.command()).toBeUndefined();
        expect(page.button('e2ee.remoteMachine.copyCommand')).toBeUndefined();

        page.relay.failure = null;
        await act(async () => page.button('e2ee.remoteMachine.renew')!.click());
        expect(page.command()).toContain("--e2ee-offer '2'");
        expect(page.status()).toBe('e2ee.remoteMachine.status.pending');
        expect(page.countdown()).toContain('10:00');
      } finally {
        await page.close();
      }
    });

    it('leaves a claimed command past its deadline to the relay', async () => {
      const page = await openPairing();
      try {
        page.relay.status = 'claimed';
        await page.pass(lifetimeMs + refreshMs);
        expect(page.status()).toBe('e2ee.remoteMachine.status.claimed');
        expect(page.button('e2ee.remoteMachine.allow')).toBeDefined();
        expect(page.countdown()).toBeUndefined();

        page.relay.status = 'expired';
        await page.pass();
        expect(page.status()).toBe('e2ee.remoteMachine.status.expired');
        expect(page.button('e2ee.remoteMachine.renew')).toBeDefined();
      } finally {
        await page.close();
      }
    });

    it('keeps the view through a failed refresh and reports only a lasting failure', async () => {
      const page = await openPairing();
      try {
        page.relay.status = 'claimed';
        await page.pass();
        page.relay.failure = new TypeError('Failed to fetch');
        await page.pass();
        expect(page.alert()).toBeUndefined();
        expect(page.shownSummary()).toBe(summary);
        expect(page.button('e2ee.remoteMachine.allow')!.disabled).toBe(false);

        await page.pass(5 * refreshMs);
        expect(page.alert()).toBeDefined();
        expect(page.shownSummary()).toBe(summary);

        page.relay.failure = null;
        await page.pass();
        expect(page.alert()).toBeUndefined();
      } finally {
        await page.close();
      }
    });

    it('drops a failed manual check once a refresh succeeds, but keeps a failed authorization or cancellation', async () => {
      const page = await openPairing();
      try {
        page.relay.status = 'claimed';
        await page.pass();
        page.relay.failure = new TypeError('Failed to fetch');
        await act(async () => page.button('e2ee.remoteMachine.check')!.click());
        expect(page.alert()).toBe('e2ee.accountPair.error.unavailable');
        page.relay.failure = null;
        await page.pass();
        expect(page.alert()).toBeUndefined();

        page.relay.approvalFailure = new TypeError('Failed to fetch');
        await act(async () => page.button('e2ee.remoteMachine.allow')!.click());
        expect(page.alert()).toBe('e2ee.accountPair.error.unavailable');
        await page.pass(5 * refreshMs);
        expect(page.alert()).toBe('e2ee.accountPair.error.unavailable');

        page.relay.cancelFailure = new Error('e2ee_pairing_forbidden');
        await act(async () => page.button('common.cancel')!.click());
        await page.pass(5 * refreshMs);
        expect(page.alert()).toBe('e2ee.remoteMachine.forbidden');
      } finally {
        await page.close();
      }
    });

    it('lets the user authorize during a slow refresh, whose late answer changes nothing', async () => {
      const page = await openPairing();
      try {
        page.relay.status = 'claimed';
        await page.pass();
        let release = () => {};
        page.relay.hold = new Promise((resolve) => (release = resolve));
        await page.pass();
        const allow = page.button('e2ee.remoteMachine.allow')!;
        expect(allow.disabled).toBe(false);
        await act(async () => allow.click());
        expect(page.status()).toBe('e2ee.remoteMachine.status.admitted');

        await act(async () => release());
        expect(page.status()).toBe('e2ee.remoteMachine.status.admitted');
      } finally {
        await page.close();
      }
    });

    it('stops reading while closed and catches up when reopened', async () => {
      const page = await openPairing();
      try {
        await page.show(false);
        const reads = page.relay.reads;
        page.relay.status = 'claimed';
        await page.pass(10 * refreshMs);
        expect(page.relay.reads).toBe(reads);

        await page.show(true);
        await page.pass(0);
        expect(page.shownSummary()).toBe(summary);
      } finally {
        await page.close();
      }
    });
  });
});
