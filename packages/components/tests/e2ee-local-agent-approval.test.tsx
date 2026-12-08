// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { E2eeWorkspaceRuntime } from '@lody/platform';
import {
  E2eeLocalAgentApproval,
  LOCAL_AGENT_RECHECK_DELAYS_MS,
  LOCAL_AGENT_STEP_DEADLINE_MS,
  localAgentRunsWorkspace,
} from '../src/components/e2ee-local-agent-approval';
import type { ElectronCliState } from '@lody/shared';
import { createTestI18n, withTestI18n } from './test-i18n';

const testI18n = createTestI18n({ keyLabels: true });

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
  });
  const render = (enabled = true, localAgentRunning: boolean | null = false) =>
    act(async () =>
      root.render(
        withTestI18n(
          <E2eeLocalAgentApproval
            workspaceId="workspace"
            runtime={runtime}
            enabled={enabled}
            localAgentRunning={localAgentRunning}
          />,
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
    await render(true, null);
    expect(container.textContent).toBe('');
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
      expect(container.textContent).toContain('e2ee.localAgent.waiting');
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
    expect(container.textContent).toContain('e2ee.localAgent.preparationPending');
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(admitted).toBe(false);
    runtime.prepareLocalAgent = prepare;
    await render();
    await click('common.tryAgain');
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(admitted).toBe(false);
    await click('e2ee.localAgent.allow');
    expect(admitted).toBe(true);
    expect(container.textContent).toBe('');
  });
  it('asks again when a lost CLI identity starts a new session after approval', async () => {
    ready = false;
    await render();
    await click('e2ee.localAgent.enable');
    await click('e2ee.localAgent.allow');
    session = 'replacement-session';
    admitted = false;
    await click('common.tryAgain');
    expect(admitted).toBe(false);
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain(
      'e2ee.localAgent.fileProtection'
    );
    ready = true;
    await click('e2ee.localAgent.allow');
    expect(admitted).toBe(true);
    expect(container.textContent).toBe('');
  });
  it('requires explicit approval and discloses file protection before admitting', async () => {
    await render();
    expect(prepared).toBe(false);
    await click('e2ee.localAgent.enable');
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain(
      'e2ee.localAgent.fileProtection'
    );
    expect(admitted).toBe(false);
    await click('e2ee.localAgent.allow');
    expect(admitted).toBe(true);
    expect(container.textContent).toBe('');
  });
  it('cancels before approval without admitting', async () => {
    await render();
    await click('e2ee.localAgent.enable');
    await click('common.cancel');
    expect(admitted).toBe(false);
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  });
  it('retains a successful admission while waiting and retries activation without asking again', async () => {
    ready = false;
    await render();
    await click('e2ee.localAgent.enable');
    await click('e2ee.localAgent.allow');
    expect(admitted).toBe(true);
    expect(container.textContent).toContain('e2ee.localAgent.waiting');
    admissionFails = true;
    await click('common.tryAgain');
    expect(container.textContent).toContain('e2ee.localAgent.admittedRetry');
    expect(admitted).toBe(true);
    admissionFails = false;
    ready = true;
    await click('common.tryAgain');
    expect(container.textContent).toBe('');
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  });
  it('retries a temporary failure after confirmation without losing the approval session', async () => {
    admissionFails = true;
    await render();
    await click('e2ee.localAgent.enable');
    await click('e2ee.localAgent.allow');
    expect(container.textContent).toContain('e2ee.localAgent.approvedRetry');
    expect(admitted).toBe(false);
    admissionFails = false;
    await click('common.tryAgain');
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
      expect(container.textContent).toContain('e2ee.localAgent.waiting');
      ready = true;
      await act(async () => vi.advanceTimersByTime(LOCAL_AGENT_RECHECK_DELAYS_MS[0]!));
      expect(document.querySelector('[role="alertdialog"]')).toBeNull();
      expect(container.textContent).toBe('');
    } finally {
      vi.useRealTimers();
    }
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
      expect(container.textContent).toContain('common.tryAgain');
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

  it('stops checking automatically after its bounded rounds and leaves retry to the user', async () => {
    vi.useFakeTimers();
    try {
      ready = false;
      let admissions = 0;
      const admitOriginal = runtime.admitLocalAgent!;
      runtime.admitLocalAgent = async (...args) => {
        admissions++;
        return admitOriginal(...args);
      };
      await render();
      await click('e2ee.localAgent.enable');
      await click('e2ee.localAgent.allow');
      for (const delay of LOCAL_AGENT_RECHECK_DELAYS_MS)
        await act(async () => vi.advanceTimersByTime(delay));
      expect(admissions).toBe(1 + LOCAL_AGENT_RECHECK_DELAYS_MS.length);
      await act(async () => vi.advanceTimersByTime(10 * LOCAL_AGENT_STEP_DEADLINE_MS));
      expect(admissions).toBe(1 + LOCAL_AGENT_RECHECK_DELAYS_MS.length);
      expect(container.textContent).toContain('e2ee.localAgent.waiting');
      ready = true;
      await click('common.tryAgain');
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
    expect(container.textContent).toContain('e2ee.localAgent.waiting');
    admitted = false;
    let admittedOther = false;
    runtime.admitLocalAgent = async () => {
      admittedOther = true;
      return { admitted: true, ready: true };
    };
    await act(async () =>
      root.render(
        withTestI18n(
          <E2eeLocalAgentApproval workspaceId="other" runtime={runtime} enabled />,
          testI18n
        )
      )
    );
    expect(container.textContent).toContain('e2ee.localAgent.enable');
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
      expect(container.textContent).toContain('e2ee.localAgent.waiting');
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
  it('shows the exact summary and file protection before separate approval, then preserves pending installation', async () => {
    const { E2eeRemoteMachinePairing } =
      await import('../src/components/pages/e2ee-remote-machine-pairing');
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const pairingSessionId = '11'.repeat(16),
      summary = Array(8).fill('12345678').join(' ');
    let state: 'claimed' | 'admitted' = 'claimed';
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
      expiresAt: 2_000_000,
      location: { country: 'CN', city: 'Shanghai' },
    });
    const runtime = {
      beginRemoteMachinePairing: async () => ({
        ...view(),
        command: 'lody machine pair --offer synthetic-command',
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
      expect(
        container.querySelector('[aria-label="e2ee.remoteMachine.command"]')?.textContent
      ).toContain('synthetic-command');
      expect(container.textContent).not.toContain(summary);
      await click('e2ee.remoteMachine.check');
      expect(state).toBe('claimed');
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
            expiresAt: 2_000_000,
            location: null,
          }
        : {
            pairingSessionId,
            summary: null,
            material,
            status: state,
            noAdmissionReserved: true,
            expiresAt: 2_000_000,
            location: null,
          };
    let admitted = false;
    const runtime = {
      beginRemoteMachinePairing: async () => ({
        ...view(),
        command: 'lody machine pair --offer x',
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
        expiresAt: 2_000_000,
        material: null,
        location: null,
        command: 'lody machine pair --offer x',
      }),
      inspectRemoteMachinePairing: async () => ({
        pairingSessionId,
        status: 'claimed' as const,
        expiresAt: 2_000_000,
        material,
        location: null,
        summary: macVerified ? summary : null,
        macVerified,
      }),
      approveRemoteMachinePairing: async () => ({ admitted: true, ready: true }),
      cancelRemoteMachinePairing: async () => ({
        pairingSessionId,
        status: 'cancelled' as const,
        expiresAt: 2_000_000,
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

  it('harness PairPanel refuses to auto-approve claimed sessions unless macVerified is true', async () => {
    vi.useFakeTimers();
    const [
      { createStore, Provider },
      { MotionGlobalConfig },
      { PlatformContext },
      { currentWorkspaceIdAtom },
      { PairPanel },
    ] = await Promise.all([
      import('jotai'),
      import('framer-motion'),
      import('@lody/platform/react'),
      import('../src/atoms/workspace-context'),
      import('../src/components/harness/pair'),
    ]);
    const prevSkipAnimations = MotionGlobalConfig.skipAnimations;
    MotionGlobalConfig.skipAnimations = true;
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const pairingSessionId = '44'.repeat(16);
    const summary = Array(8).fill('cccccccc').join(' ');
    const material = {
      ok: true as const,
      version: 2 as const,
      type: 'prepare' as const,
      machineId: 'machine-mitm',
      pairingSessionId,
      deviceId: '33'.repeat(32),
      possessionEvidenceHex: '44'.repeat(7200),
      credentialHash: '55'.repeat(32),
      bindingSignature: '66'.repeat(64),
      protection: 'file' as const,
    };
    const renderPair = async (macVerified: boolean | undefined) => {
      const store = createStore();
      store.set(currentWorkspaceIdAtom, 'workspace');
      const approveCalls: Array<{ session: string; summary: string }> = [];
      let inspectCount = 0;
      const runtime = {
        beginRemoteMachinePairing: async () => ({
          pairingSessionId,
          status: 'pending' as const,
          expiresAt: 2_000_000,
          material: null,
          location: null,
          command: 'lody machine pair --offer secret-offer',
        }),
        inspectRemoteMachinePairing: async () => {
          inspectCount += 1;
          return {
            pairingSessionId,
            status: 'claimed' as const,
            expiresAt: 2_000_000,
            material,
            location: null,
            summary,
            ...(macVerified === undefined ? {} : { macVerified }),
          };
        },
        approveRemoteMachinePairing: async (_workspace: string, session: string, sum: string) => {
          approveCalls.push({ session, summary: sum });
          return { admitted: true, ready: true };
        },
        cancelRemoteMachinePairing: async () => ({
          pairingSessionId,
          status: 'cancelled' as const,
          expiresAt: 2_000_000,
          material: null,
          location: null,
        }),
      };
      await act(async () =>
        root.render(
          <Provider store={store}>
            <PlatformContext.Provider value={{ e2eeWorkspaces: { runtime } } as never}>
              {withTestI18n(<PairPanel />, testI18n)}
            </PlatformContext.Provider>
          </Provider>
        )
      );
      const remoteCard = Array.from(container.querySelectorAll('button[role="radio"]')).find(
        (node) => node.textContent?.includes('harness.pair.remoteTitle')
      ) as HTMLButtonElement | undefined;
      expect(remoteCard).toBeDefined();
      await act(async () => {
        remoteCard!.click();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_600);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_600);
      });
      return { approveCalls, inspectCount };
    };
    try {
      const unverifiedFalse = await renderPair(false);
      expect(unverifiedFalse.inspectCount).toBe(1);
      expect(unverifiedFalse.approveCalls).toEqual([]);
      expect(container.textContent).toContain('harness.pair.statusMacFailed');

      await act(async () => root.render(<></>));
      const unverifiedOmitted = await renderPair(undefined);
      expect(unverifiedOmitted.inspectCount).toBe(1);
      expect(unverifiedOmitted.approveCalls).toEqual([]);

      await act(async () => root.render(<></>));
      const verified = await renderPair(true);
      expect(verified.approveCalls).toEqual([{ session: pairingSessionId, summary }]);
    } finally {
      MotionGlobalConfig.skipAnimations = prevSkipAnimations;
      vi.useRealTimers();
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
