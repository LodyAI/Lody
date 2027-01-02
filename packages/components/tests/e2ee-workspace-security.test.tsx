// @vitest-environment jsdom
import { act, type ComponentProps, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Result } from 'effect';
import {
  Bytes,
  exportVerifiedState,
  hashRecordBytes,
  verifyLedger,
} from '@lody/e2ee-core/protocol';
import { appendVectorRecord, ledgerVector, vectorSigner } from './e2ee-ledger-vector';
import { Provider, createStore } from 'jotai';
import { PlatformContext } from '@lody/platform/react';
import {
  LOCAL_PLATFORM_CAPABILITIES,
  createStaticStore,
  type E2eeManagementState,
  type PlatformProvider,
} from '@lody/platform';
import { TEST_CLOUD_PLATFORM } from './test-platform';
import { workspaceContentModeAtom } from '../src/atoms/workspace-content-mode';
import {
  E2eeMachineSharingSettings,
  MachineForkConflictBanner,
} from '../src/components/settings/e2ee/machine-sharing-settings';
import { subscribeE2eeMachineSharingChanges } from '../src/providers/e2ee-runtime-notifications';
import { WorkspaceSettings } from '../src/components/settings/e2ee/workspace-security';
import { E2eeWorkspaceConsole } from '../src/components/pages/e2ee-workspace-console';
import { RecoveryVaultSection } from '../src/components/settings/e2ee/recovery-vault-section';
import { E2eeSetupCard } from '../src/components/e2ee-setup-card';
import { RecoveryAccountPage } from '../src/components/settings/e2ee/recovery-host';
import { StableSessionContext, type StableSessionValue } from '../src/hooks/useStableSession';
import { E2eeRecoveryHostContext } from '../src/components/settings/e2ee/recovery-host';
import {
  RecoverySectionPlacementContext,
  type RecoveryPlan,
  type RecoveryPort,
  type RecoverySectionPlacement,
} from '../src/components/settings/e2ee/recovery-port';
import {
  currentWorkspaceSlugAtom,
  settingsActiveTabAtom,
  settingsDialogOpenAtom,
  settingsEncryptionSectionAtom,
} from '../src/atoms';
import { developerModeEnabledAtom, e2eeRecoveryVaultEnabledAtom } from '../src/atoms/settings';
import { MachineDetailPane } from '../src/components/settings/machine-detail-pane';
import { collectE2eeDeviceProfile } from '../src/lib/e2ee-device-profile';
import { useDeviceDirectory } from '../src/components/settings/e2ee/security-state';
import { E2eeSettingsIcon } from '../src/components/settings/e2ee/security-state';
import {
  E2eeSecurityPanel,
  E2eeDevicesPanel,
} from '../src/components/settings/e2ee/security-panel';
const navigation = vi.hoisted(() => ({ target: null as unknown }));
vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => async (target: unknown) => {
    navigation.target = target;
  },
  useRouter: () => ({ history: { canGoBack: () => false, back: () => {} } }),
}));
vi.mock('../src/hooks/use-authenticated-convex', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/hooks/use-authenticated-convex')>()),
  useAuthenticatedConvex: () => ({ requestAuthRecovery: vi.fn() }),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../src/components/settings/account-setting', () => ({
  AccountSettingsComponent: (props: {
    onOpenMembers?: () => void;
    encryptedMembers?: (context: { accountList: ReactNode }) => ReactNode;
    workspaceSecuritySlot?: ReactNode;
  }) => (
    <>
      {props.workspaceSecuritySlot}
      {props.encryptedMembers?.({ accountList: <p>account list</p> })}
      <p>
        ordinary settings
        {props.onOpenMembers && (
          <button type="button" onClick={props.onOpenMembers}>
            danger zone transfer
          </button>
        )}
      </p>
    </>
  ),
}));
describe('recovery vault settings', () => {
  it('asks the desktop for its recovery state once, not on every render', async () => {
    const calls = new Map<string, number>();
    const answers: Record<string, unknown> = {
      'e2ee.recoveryReplacementPlan': {
        hasVault: true,
        replaceable: true,
        replacing: false,
        covered: [],
        uncovered: [],
      },
      'e2ee.recentAccountSecurityEvents': [],
      'e2ee.recoveryPasskeyAvailable': true,
    };
    const ipc = {
      invoke: async (channel: string) => {
        calls.set(channel, (calls.get(channel) ?? 0) + 1);
        return answers[channel];
      },
      on: () => () => {},
    };
    vi.stubGlobal('ipc', ipc);
    const store = createStore();
    store.set(developerModeEnabledAtom, true);
    store.set(e2eeRecoveryVaultEnabledAtom, true);
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <Provider store={store}>
            <RecoveryVaultSection />
          </Provider>
        );
      });
      for (let tick = 0; tick < 20; tick++) await act(async () => {});
      expect(container.querySelector('[data-testid="e2ee-recovery-more-file"]')).not.toBeNull();
      expect(calls.get('e2ee.recoveryReplacementPlan')).toBe(1);
    } finally {
      act(() => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  });

  it('is enabled by default without requiring developer mode', async () => {
    vi.stubGlobal('ipc', {
      invoke: async (channel: string) =>
        channel === 'e2ee.recoveryReplacementPlan'
          ? { hasVault: false, replaceable: false, replacing: false, covered: [], uncovered: [] }
          : channel === 'e2ee.recoveryPasskeyAvailable'
            ? false
            : [],
      on: () => () => {},
    });
    const store = createStore();
    expect(store.get(developerModeEnabledAtom)).toBe(false);
    expect(store.get(e2eeRecoveryVaultEnabledAtom)).toBe(true);
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <Provider store={store}>
            <RecoveryVaultSection />
          </Provider>
        );
      });
      for (let tick = 0; tick < 10; tick++) await act(async () => {});
      expect(
        container.querySelector('button[aria-label="e2ee.recovery.createWithPassword"]')
      ).not.toBeNull();
    } finally {
      act(() => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  });
});

describe('desktop account recovery page', () => {
  const signedIn = { data: { user: { id: 'account-1' } } } as unknown as StableSessionValue;
  const renderPage = async (platform: PlatformProvider, readsPlan: boolean) => {
    const calls: string[] = [];
    let planRead!: () => void;
    const planAnswered = new Promise<void>((resolve) => {
      planRead = resolve;
    });
    vi.stubGlobal('ipc', {
      invoke: async (channel: string) => {
        calls.push(channel);
        if (channel === 'e2ee.recoveryReplacementPlan') queueMicrotask(planRead);
        return channel === 'e2ee.recoveryReplacementPlan'
          ? { hasVault: false, replaceable: false, replacing: false, covered: [], uncovered: [] }
          : channel === 'e2ee.recoveryPasskeyAvailable'
            ? false
            : [];
      },
      on: () => () => {},
    });
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <PlatformContext.Provider value={platform}>
          <StableSessionContext.Provider value={signedIn}>
            <Provider store={createStore()}>
              <RecoveryAccountPage />
            </Provider>
          </StableSessionContext.Provider>
        </PlatformContext.Provider>
      );
    });
    if (readsPlan) await act(() => planAnswered);
    return {
      calls,
      text: container.textContent ?? '',
      hasButton: (name: string) => container.querySelector(`button[aria-label="${name}"]`) !== null,
      dispose: () => {
        act(() => root.unmount());
        container.remove();
        vi.unstubAllGlobals();
      },
    };
  };

  it('manages recovery from Settings > Account without opening an encrypted workspace', async () => {
    const page = await renderPage(TEST_CLOUD_PLATFORM, true);
    try {
      expect(page.hasButton('e2ee.recovery.createWithPassword')).toBe(true);
      expect(page.calls).toContain('e2ee.recoveryReplacementPlan');
    } finally {
      page.dispose();
    }
  });

  it('says recovery is unavailable on a local-only desktop and never asks main', async () => {
    const page = await renderPage(
      { ...TEST_CLOUD_PLATFORM, kind: 'local', capabilities: LOCAL_PLATFORM_CAPABILITIES },
      false
    );
    try {
      expect(page.text).toContain('e2ee.recovery.unavailable');
      expect(page.calls).toEqual([]);
    } finally {
      page.dispose();
    }
  });
});

/** A browser-shaped host's port that answers `plan` and nothing else unless overridden. */
const fakeRecoveryPort = (
  plan: RecoveryPlan,
  overrides: Partial<RecoveryPort> = {}
): RecoveryPort => {
  const refuse = async (): Promise<never> => {
    throw new Error('e2ee_recovery_failed');
  };
  return {
    plan: async () => plan,
    securityEvents: async () => [],
    passkeyAvailable: async () => false,
    create: refuse,
    restore: refuse,
    setupWorkspace: refuse,
    setupWorkspaces: refuse,
    passkeyDefaultLabel: refuse,
    addPasskey: refuse,
    listPasskeys: refuse,
    removePasskey: refuse,
    checkFile: null,
    replacement: null,
    ...overrides,
  };
};

describe('recovery vault settings actions', () => {
  // A plan given as a function is asked again on every load, so it can fail and then recover.
  // Without a host port the section runs over the desktop IPC adapter.
  const mount = async (
    plan: unknown,
    handlers: Record<string, (...args: unknown[]) => unknown> = {},
    port?: RecoveryPort,
    placement: RecoverySectionPlacement = {}
  ) => {
    const answers: Record<string, unknown> = {
      'e2ee.recentAccountSecurityEvents': [],
      'e2ee.recoveryPasskeyAvailable': true,
    };
    if (!port)
      vi.stubGlobal('ipc', {
        invoke: async (channel: string, ...args: unknown[]) =>
          channel === 'e2ee.recoveryReplacementPlan'
            ? typeof plan === 'function'
              ? plan()
              : plan
            : handlers[channel]
              ? handlers[channel](...args)
              : answers[channel],
        on: () => () => {},
      });
    const store = createStore();
    store.set(developerModeEnabledAtom, true);
    store.set(e2eeRecoveryVaultEnabledAtom, true);
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <Provider store={store}>
          <E2eeRecoveryHostContext.Provider value={port ? { port } : null}>
            {/* No device of the open workspace's ledger is a recovery device yet. */}
            <RecoverySectionPlacementContext value={{ ledgerDevices: [], ...placement }}>
              <RecoveryVaultSection />
            </RecoverySectionPlacementContext>
          </E2eeRecoveryHostContext.Provider>
        </Provider>
      );
    });
    const settle = async () => {
      for (let tick = 0; tick < 20; tick++) await act(async () => {});
    };
    await settle();
    // The other workspaces' summary is a disclosure, not an action.
    const buttons = () =>
      [...container.querySelectorAll('button')].filter(
        (button) => button.dataset.testid !== 'e2ee-recovery-others'
      );
    const name = (button: HTMLButtonElement) =>
      button.textContent ? (button.getAttribute('aria-label') ?? button.textContent) : '';
    return {
      get labels() {
        return buttons().map(name).filter(Boolean);
      },
      get visibleLabels() {
        return buttons()
          .map((button) => button.textContent)
          .filter(Boolean);
      },
      get primary() {
        return buttons()
          .filter((button) => button.dataset.variant === 'primary')
          .map(name);
      },
      get text() {
        return container.textContent ?? '';
      },
      /** The status of the open workspace (`here`) and of every other listed one. */
      get statuses() {
        return Object.fromEntries(
          [...container.querySelectorAll('[data-recovery-status]')].map((node) => [
            node.closest('[data-recovery-workspace]')?.getAttribute('data-recovery-workspace') ??
              'here',
            node.getAttribute('data-recovery-status'),
          ])
        );
      },
      clickId: async (testId: string) => {
        await act(async () =>
          container.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)!.click()
        );
        await settle();
      },
      click: async (label: string) => {
        const button = buttons().find((b) => name(b) === label);
        if (!button) throw new Error(`no ${label} button`);
        await act(async () => button.click());
        await settle();
      },
      openMore: async (method: 'file' | 'passkey' | 'password') => {
        const trigger = container.querySelector<HTMLButtonElement>(
          `[data-testid="e2ee-recovery-more-${method}"]`
        );
        if (!trigger) throw new Error(`no overflow trigger for ${method}`);
        await act(async () => trigger.click());
        await settle();
        return [...document.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent);
      },
      clickMenuItem: async (method: 'file' | 'passkey' | 'password', label: string) => {
        const trigger = container.querySelector<HTMLButtonElement>(
          `[data-testid="e2ee-recovery-more-${method}"]`
        );
        if (!trigger) throw new Error(`no overflow trigger for ${method}`);
        await act(async () => trigger.click());
        await settle();
        const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
          (el) => el.textContent === label
        );
        if (!item) throw new Error(`no ${label} menuitem`);
        await act(async () => item.click());
        await settle();
      },
      done: () => {
        act(() => root.unmount());
        container.remove();
        vi.unstubAllGlobals();
      },
    };
  };
  const workspace = (id: string, status: unknown) => ({ id, name: `Workspace ${id}`, status });
  const typeInput = async (testId: string, value: string) => {
    const input = document.body.querySelector<HTMLInputElement>(`[data-testid="${testId}"]`)!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  const dialogButton = (label: string) =>
    [...document.body.querySelectorAll('button')].find(
      (b) => b.textContent === label && b.closest('[role="alertdialog"]')
    );

  it('recommends passkey creation when available and falls back to password otherwise', async () => {
    const withPasskey = await mount({
      hasVault: false,
      replaceable: false,
      replacing: false,
      covered: [workspace('a', { kind: 'notSet' })],
      uncovered: [],
    });
    try {
      expect(withPasskey.labels).toEqual([
        'e2ee.recovery.createWithPasskey',
        'e2ee.recovery.createWithPassword',
        'e2ee.recovery.create',
      ]);
      expect(withPasskey.primary).toEqual(['e2ee.recovery.createWithPasskey']);
      expect(withPasskey.visibleLabels).toEqual(
        expect.arrayContaining(['e2ee.recovery.setUpShort', 'e2ee.recovery.createShort'])
      );
      expect(withPasskey.visibleLabels).not.toContain('e2ee.recovery.createWithPasskey');
    } finally {
      withPasskey.done();
    }

    const withoutPasskey = await mount(
      {
        hasVault: false,
        replaceable: false,
        replacing: false,
        covered: [workspace('a', { kind: 'notSet' })],
        uncovered: [],
      },
      { 'e2ee.recoveryPasskeyAvailable': () => false }
    );
    try {
      expect(withoutPasskey.labels).toEqual([
        'e2ee.recovery.createWithPassword',
        'e2ee.recovery.create',
      ]);
      expect(withoutPasskey.primary).toEqual(['e2ee.recovery.createWithPassword']);
    } finally {
      withoutPasskey.done();
    }
  });

  it('creates with password, saves an offline recovery file later, and nudges removing password after passkey setup', async () => {
    let state = {
      hasVault: false,
      replaceable: false,
      replacing: false,
      methods: { hasFile: false, hasPassword: false, hasPasskey: false as boolean | null },
      covered: [workspace('a', { kind: 'verified', update: 1 })],
      uncovered: [],
    };
    const calls: unknown[] = [];
    const view = await mount(() => state, {
      'e2ee.recoveryPasskeyAvailable': () => false,
      'e2ee.createRecoveryVault': (options) => {
        calls.push(['create', options]);
        state = {
          ...state,
          hasVault: true,
          replaceable: true,
          methods: { hasFile: false, hasPassword: true, hasPasskey: false },
        };
        return { outcome: 'created', vaultId: 'a'.repeat(32) };
      },
      'e2ee.saveRecoveryVaultFile': (method, options) => {
        calls.push(['saveFile', method, options]);
        state = {
          ...state,
          methods: { hasFile: true, hasPassword: true, hasPasskey: true },
        };
        return { outcome: 'saved', vaultId: 'a'.repeat(32) };
      },
      'e2ee.removeRecoveryPassword': (method, options) => {
        calls.push(['removePassword', method, options]);
        state = {
          ...state,
          methods: { hasFile: true, hasPassword: false, hasPasskey: true },
        };
        return { outcome: 'removed' };
      },
    });
    try {
      await view.click('e2ee.recovery.createWithPassword');
      await typeInput('e2ee-recovery-new-password', 'short');
      await typeInput('e2ee-recovery-confirm-password', 'short');
      expect(dialogButton('e2ee.recovery.createWithPassword')?.disabled).toBe(true);
      await typeInput('e2ee-recovery-new-password', 'correct-horse-battery-staple');
      await typeInput('e2ee-recovery-confirm-password', 'mismatch-horse-battery-staple');
      expect(dialogButton('e2ee.recovery.createWithPassword')?.disabled).toBe(true);
      await typeInput('e2ee-recovery-confirm-password', 'correct-horse-battery-staple');
      expect(dialogButton('e2ee.recovery.createWithPassword')?.disabled).toBe(false);
      await act(async () => dialogButton('e2ee.recovery.createWithPassword')!.click());
      for (let tick = 0; tick < 10; tick++) await act(async () => {});

      expect(calls[0]).toEqual([
        'create',
        { method: 'password', password: 'correct-horse-battery-staple' },
      ]);
      expect(view.labels).not.toContain('e2ee.recovery.check');
      expect(view.labels).toContain('e2ee.recovery.saveFile');
      expect(view.primary).toEqual([]);
      await view.click('e2ee.recovery.saveFile');
      const decision = document.querySelector('[role="alertdialog"]');
      await act(async () => dialogButton('common.continue')!.click());
      expect(document.querySelector('[role="alertdialog"]')).toBe(decision);
      await typeInput('e2ee-recovery-unlock-password', 'correct-horse-battery-staple');
      await act(async () => dialogButton('e2ee.recovery.switchAddSubmit')!.click());
      for (let tick = 0; tick < 10; tick++) await act(async () => {});

      expect(calls[1]).toEqual([
        'saveFile',
        'password',
        { password: 'correct-horse-battery-staple' },
      ]);
      // Now both Passkey and Password are active: the security nudge recommends removing password.
      const nudge = document.body.querySelector('[data-testid="e2ee-recovery-password-nudge"]');
      expect(nudge).not.toBeNull();
      expect(nudge?.textContent).toContain('e2ee.recovery.passwordNudgeTitle');
      await act(async () => nudge!.querySelector('button')!.click());
      await act(async () => dialogButton('e2ee.recovery.passwordRemove')!.click());
      for (let tick = 0; tick < 10; tick++) await act(async () => {});

      expect(calls[2]).toEqual(['removePassword', 'file', undefined]);
      expect(
        document.body.querySelector('[data-testid="e2ee-recovery-password-nudge"]')
      ).toBeNull();
    } finally {
      view.done();
    }
  });

  it('says why the last way to open the backup cannot be removed', async () => {
    const view = await mount(
      {
        hasVault: true,
        replaceable: true,
        replacing: false,
        methods: { hasFile: true, hasPassword: true, hasPasskey: false },
        covered: [],
        uncovered: [],
      },
      {
        'e2ee.removeRecoveryPassword': () => {
          throw new Error('e2ee_recovery_last-method');
        },
      }
    );
    try {
      await view.clickMenuItem('password', 'e2ee.recovery.passwordRemove');
      await act(async () => dialogButton('e2ee.recovery.passwordRemove')!.click());
      for (let tick = 0; tick < 10; tick++) await act(async () => {});
      expect(view.text).toContain('e2ee.recovery.lastMethod');
    } finally {
      view.done();
    }
  });

  it('leads with the open workspace and calls only a verified backup backed up', async () => {
    const plan = {
      hasVault: true,
      replaceable: true,
      replacing: false,
      covered: [
        workspace('a', { kind: 'notSet' }),
        workspace('b', { kind: 'saved' }),
        workspace('c', { kind: 'verified', update: 3 }),
        workspace('e', { kind: 'unknown' }),
      ],
      uncovered: [workspace('d', { kind: 'notSet' })],
    };
    const opened: string[] = [];
    const view = await mount(plan, {}, undefined, {
      workspaceId: 'a',
      onOpenOtherWorkspace: (id) => opened.push(id),
    });
    try {
      expect(view.statuses).toEqual({ here: 'missing' });
      expect(view.primary).toEqual(['e2ee.recovery.backup']);
      expect(view.labels).not.toContain('e2ee.recovery.create');
      expect(await view.openMore('file')).toEqual([
        'e2ee.recovery.check',
        'e2ee.recovery.replace',
        'e2ee.recovery.restore',
      ]);
      // The others are one summary line until asked for.
      for (const state of ['done', 'missing', 'unconfirmed'])
        expect(view.text.includes(`e2ee.recovery.others.${state}`)).toBe(state !== 'missing');
      await view.clickId('e2ee-recovery-others');
      expect(view.statuses).toEqual({
        here: 'missing',
        b: 'unconfirmed',
        c: 'done',
        e: 'unconfirmed',
        d: 'unconfirmed',
      });
      // What this device cannot back up is fixed from that workspace.
      await view.click('e2ee.recovery.others.openNamed');
      expect(opened).toEqual(['e']);
    } finally {
      view.done();
    }

    for (const [kind, state] of [
      ['saved', 'unconfirmed'],
      ['unknown', 'unconfirmed'],
      ['verified', 'done'],
      ['revoked', 'missing'],
    ] as const) {
      const open = await mount(
        { ...plan, covered: [workspace('a', { kind, update: 1 })], uncovered: [] },
        {},
        undefined,
        { workspaceId: 'a' }
      );
      try {
        expect(open.statuses).toEqual({ here: state });
        expect(open.primary).toEqual(
          kind === 'saved'
            ? ['e2ee.recovery.backup']
            : kind === 'revoked'
              ? ['e2ee.recovery.replace']
              : []
        );
        expect(open.text.includes('e2ee.recovery.here.revoked')).toBe(kind === 'revoked');
      } finally {
        open.done();
      }
    }
  });

  it('takes a missing record for a missing backup only where the ledger agrees', async () => {
    const device = (kind: 'personal' | 'recovery', cryptoUserId: string, self = false) => ({
      key: `${kind}-${cryptoUserId}`,
      kind,
      cryptoUserId,
      machineId: null,
      self,
      mayRevoke: true,
    });
    const me = device('personal', 'me', true);
    for (const [ledgerDevices, here, backsUp] of [
      // A replacement made elsewhere may have left this workspace on the old recovery.
      [[me, device('recovery', 'me')], 'unconfirmed', true],
      [[me, device('recovery', 'someone-else')], 'missing', true],
      [null, 'unconfirmed', true],
      [undefined, 'unconfirmed', false],
    ] as const) {
      const view = await mount(
        {
          hasVault: true,
          replaceable: true,
          replacing: false,
          covered: [workspace('a', { kind: 'notSet' }), workspace('b', { kind: 'notSet' })],
          uncovered: [],
        },
        {},
        undefined,
        { workspaceId: 'a', ledgerDevices }
      );
      try {
        await view.clickId('e2ee-recovery-others');
        // Nobody reads the other workspace's ledger here.
        expect(view.statuses).toEqual({ here, b: 'unconfirmed' });
        const offers = (id: string) =>
          document.querySelector(`[data-testid="e2ee-recovery-backup-${id}"]`) !== null;
        expect([offers('here'), offers('b')]).toEqual([backsUp, true]);
      } finally {
        view.done();
      }
    }
  });

  it('backs up the open workspace alone and reports it only once verified', async () => {
    let outcome = 'Failed';
    let recoverable = false;
    const requests: unknown[] = [];
    const view = await mount(
      undefined,
      {},
      fakeRecoveryPort(
        {
          hasVault: true,
          replacing: false,
          covered: [workspace('a', { kind: 'notSet' }), workspace('b', { kind: 'notSet' })],
          uncovered: [],
        } as RecoveryPlan,
        {
          setupWorkspace: async (id) => {
            requests.push(id);
            return { outcome, recoverable };
          },
        }
      ),
      { workspaceId: 'a' }
    );
    try {
      await view.clickId('e2ee-recovery-backup-here');
      expect(view.text).toContain('e2ee.recovery.failed');
      expect(view.text).not.toContain('e2ee.recovery.replacePending');
      outcome = 'Committed';
      await view.clickId('e2ee-recovery-backup-here');
      expect(view.text).toContain('e2ee.recovery.replacePending');
      expect(view.text).not.toContain('e2ee.recovery.setupDone');
      recoverable = true;
      await view.clickId('e2ee-recovery-backup-here');
      expect(view.text).toContain('e2ee.recovery.setupDone');
      expect(requests).toEqual(['a', 'a', 'a']);
    } finally {
      view.done();
    }
  });

  it('offers only a way back in to someone who cannot open the workspace', async () => {
    const plan = {
      hasVault: true,
      replaceable: true,
      replacing: false,
      methods: { hasFile: true, hasPassword: false, hasPasskey: true },
      covered: [workspace('a', { kind: 'notSet' })],
      uncovered: [workspace('locked', { kind: 'notSet' })],
    };
    const view = await mount(plan, {}, undefined, { restoreOnly: true });
    try {
      expect(view.labels.toSorted()).toEqual([
        'e2ee.recovery.restore',
        'e2ee.recovery.restorePasskey',
      ]);
      expect(view.statuses).toEqual({});
    } finally {
      view.done();
    }
    const none = await mount({ ...plan, hasVault: false, methods: undefined }, {}, undefined, {
      restoreOnly: true,
    });
    try {
      expect(none.text).toContain('e2ee.recovery.noneTitle');
      expect(none.labels).toEqual([]);
    } finally {
      none.done();
    }
    for (const shown of [
      async () => {
        throw new Error('e2ee_recovery_storage');
      },
      { ...plan, replacing: true },
    ]) {
      const other = await mount(shown, {}, undefined, { restoreOnly: true });
      try {
        expect(
          other.labels.filter(
            (label) => label !== 'common.retry' && !label.startsWith('e2ee.recovery.restore')
          )
        ).toEqual([]);
        expect(other.primary).toEqual(['e2ee.recovery.restore']);
      } finally {
        other.done();
      }
    }
    const passkeyOnly = await mount(
      { ...plan, methods: { hasFile: false, hasPassword: false, hasPasskey: true } },
      { 'e2ee.recoveryPasskeyAvailable': () => false },
      undefined,
      { restoreOnly: true }
    );
    try {
      expect(passkeyOnly.labels).toEqual([]);
      expect(passkeyOnly.text).toContain('e2ee.recovery.passkeyOnlyElsewhere');
    } finally {
      passkeyOnly.done();
    }
    const nothing = await mount({ ...plan, uncovered: [] }, {}, undefined, { restoreOnly: true });
    try {
      expect(nothing.text).toContain('e2ee.lostAll.result.none');
      expect(nothing.labels).toEqual([]);
    } finally {
      nothing.done();
    }
  });

  it('offers only continue and abandon while a replacement runs', async () => {
    const view = await mount({
      hasVault: true,
      replaceable: true,
      replacing: true,
      covered: [workspace('a', { kind: 'verified', update: 1 })],
      uncovered: [],
    });
    try {
      expect(view.labels).toEqual([
        'e2ee.recovery.replaceContinue',
        'e2ee.recovery.replaceAbandon',
      ]);
      expect(view.primary).toEqual(['e2ee.recovery.replaceContinue']);
    } finally {
      view.done();
    }
  });

  it('still offers restore during a replacement when a workspace is not covered', async () => {
    const view = await mount({
      hasVault: true,
      replaceable: true,
      replacing: true,
      covered: [workspace('a', { kind: 'verified', update: 1 })],
      uncovered: [workspace('b', { kind: 'notSet' })],
    });
    try {
      for (const label of [
        'e2ee.recovery.restore',
        'e2ee.recovery.restorePasskey',
        'e2ee.recovery.replaceContinue',
        'e2ee.recovery.replaceAbandon',
      ])
        expect(view.labels).toContain(label);
      expect(view.labels).not.toContain('e2ee.recovery.replace');
      expect(view.primary).toEqual(['e2ee.recovery.replaceContinue']);
    } finally {
      view.done();
    }
  });

  it('sets up every unfinished workspace with one unlock and counts only verified setups as done', async () => {
    const requests: unknown[][] = [];
    const view = await mount(
      {
        hasVault: true,
        replaceable: true,
        replacing: false,
        covered: [
          workspace('a', { kind: 'notSet' }),
          workspace('b', { kind: 'notSet' }),
          // Saved but unverified: its setup still has to finish.
          workspace('c', { kind: 'saved' }),
          workspace('d', { kind: 'verified', update: 2 }),
        ],
        uncovered: [],
      },
      {
        'e2ee.setupRecoveryForWorkspaces': (...args) => {
          requests.push(args);
          // b is still waiting for its envelope and c returned no result at all.
          return {
            outcome: 'settled',
            results: [
              { workspaceId: 'a', outcome: 'Committed', recoverable: true },
              { workspaceId: 'b', outcome: 'Pending', recoverable: false },
            ],
          };
        },
      }
    );
    try {
      expect(view.primary).toEqual(['e2ee.recovery.backupAll']);
      // Each unfinished workspace, the saved one included, also has its own action.
      expect(view.labels.filter((label) => label === 'e2ee.recovery.backup')).toHaveLength(3);
      await view.click('e2ee.recovery.backupAll');
      expect(requests).toEqual([[['a', 'b', 'c'], 'file']]);
      expect(view.text).toContain('e2ee.recovery.setupAllPartial');
      expect(view.text).not.toContain('e2ee.recovery.setupAllDone');
    } finally {
      view.done();
    }
  });

  it('shows progress copy on the setup button while workspace recovery setup is running', async () => {
    let settle!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      settle = resolve;
    });
    const view = await mount(
      {
        hasVault: true,
        replaceable: true,
        replacing: false,
        covered: [workspace('a', { kind: 'notSet' })],
        uncovered: [],
      },
      {
        'e2ee.setupWorkspaceRecovery': () => pending,
      }
    );
    try {
      const clickPromise = view.click('e2ee.recovery.backup');
      await Promise.resolve();
      expect(view.labels).toContain('e2ee.recovery.backingUp');
      settle({ outcome: 'Committed', recoverable: true });
      await clickPromise;
      expect(view.labels).not.toContain('e2ee.recovery.backingUp');
      expect(view.text).toContain('e2ee.recovery.setupDone');
    } finally {
      view.done();
    }
  });

  it('shows when this device last checked the recovery file', async () => {
    const view = await mount(
      {
        hasVault: true,
        replaceable: true,
        replacing: false,
        covered: [workspace('a', { kind: 'verified', update: 1 })],
        uncovered: [],
      },
      {
        'e2ee.inspectRecoveryFile': () => ({
          outcome: 'opened',
          vaultId: 'v'.repeat(32),
          workspaces: 1,
        }),
      }
    );
    try {
      expect(view.text).toContain('e2ee.recovery.methodSaved');
      expect(view.text).not.toContain('e2ee.recovery.methodVerified');
      await view.clickMenuItem('file', 'e2ee.recovery.check');
      expect(view.text).toContain('e2ee.recovery.methodVerified');
    } finally {
      view.done();
    }
  });

  it('keeps read-only actions and offers retry when the recovery state cannot be read', async () => {
    let fail = true;
    const view = await mount(async () => {
      if (fail) throw new Error('e2ee_recovery_storage');
      return {
        hasVault: true,
        replaceable: true,
        replacing: false,
        covered: [workspace('a', { kind: 'saved' })],
        uncovered: [],
      };
    });
    try {
      expect(view.text).toContain('e2ee.recovery.planFailed');
      for (const label of ['common.retry', 'e2ee.recovery.check', 'e2ee.recovery.restorePasskey'])
        expect(view.labels).toContain(label);
      const fileOverflow = await view.openMore('file');
      expect(fileOverflow).toEqual(['e2ee.recovery.create', 'e2ee.recovery.restore']);
      expect(view.primary).toEqual(['common.retry']);
      fail = false;
      await view.click('common.retry');
      expect(view.text).not.toContain('e2ee.recovery.planFailed');
      expect(view.labels).not.toContain('common.retry');
      // The saved workspace is not verified yet, so finishing its setup leads.
      expect(view.labels).toContain('e2ee.recovery.backup');
      expect(view.statuses).toEqual({ a: 'unconfirmed' });
    } finally {
      view.done();
    }
  });

  it('says it is loading until the first recovery state arrives', async () => {
    let answer: (plan: RecoveryPlan) => void = () => {};
    const port = fakeRecoveryPort(
      { hasVault: false, replacing: false, covered: [], uncovered: [] },
      { plan: () => new Promise<RecoveryPlan>((resolve) => (answer = resolve)) }
    );
    const view = await mount(undefined, {}, port);
    try {
      expect(view.text).toContain('e2ee.recovery.loading');
      expect(view.text).not.toContain('e2ee.recovery.offlineHint');
      expect(view.labels).toEqual([]);
      await act(async () =>
        answer({ hasVault: false, replacing: false, covered: [], uncovered: [] })
      );
      for (let tick = 0; tick < 5; tick++) await act(async () => {});
      expect(view.text).not.toContain('e2ee.recovery.loading');
      expect(view.primary).toEqual(['e2ee.recovery.create']);
    } finally {
      view.done();
    }
  });

  it('says recovery is off when desktop main refuses it, without retry or file actions', async () => {
    const view = await mount(async () => {
      throw new Error('Error invoking remote method: Error: e2ee_recovery_disabled');
    });
    try {
      expect(view.text).toContain('e2ee.recovery.disabled');
      expect(view.text).not.toContain('e2ee.recovery.planFailed');
      expect(view.text).not.toContain('e2ee.recovery.offlineHint');
      expect(view.labels).toEqual([]);
    } finally {
      view.done();
    }
  });

  it('never offers a file check, replacement or creation the host cannot perform', async () => {
    const requests: unknown[][] = [];
    const port = fakeRecoveryPort(
      {
        hasVault: true,
        replacing: false,
        covered: [
          workspace('a', { kind: 'notSet' }),
          workspace('b', { kind: 'verified', update: 1 }),
        ],
        uncovered: [],
      } as RecoveryPlan,
      {
        create: null,
        securityEvents: async () => [
          { id: 'event', kind: 'personal_device_recovered', occurredAt: 1 },
        ],
        setupWorkspace: async (...args) => {
          requests.push(args);
          return { outcome: 'Committed', recoverable: true };
        },
      }
    );
    const view = await mount(undefined, {}, port);
    try {
      expect(view.text).toContain('e2ee.recovery.eventRecovered');
      for (const label of [
        'e2ee.recovery.check',
        'e2ee.recovery.replace',
        'e2ee.recovery.eventNotMe',
      ])
        expect(view.labels).not.toContain(label);
      await view.click('e2ee.recovery.backup');
      expect(requests).toEqual([['a', 'file', undefined]]);
      expect(view.text).toContain('e2ee.recovery.setupDone');
    } finally {
      view.done();
    }
  });

  it('says where to create the file when the host cannot save one', async () => {
    const port = fakeRecoveryPort(
      { hasVault: false, replacing: false, covered: [], uncovered: [] },
      { create: null }
    );
    const view = await mount(undefined, {}, port);
    try {
      expect(view.text).toContain('e2ee.recovery.noneTitle');
      expect(view.text).toContain('e2ee.recovery.createElsewhere');
      expect(view.labels).toEqual([]);
    } finally {
      view.done();
    }
  });

  it('sends a replacement it cannot continue back to the device that started it and still restores', async () => {
    const port = fakeRecoveryPort(
      {
        hasVault: true,
        replacing: true,
        covered: [workspace('a', { kind: 'verified', update: 1 })],
        uncovered: [workspace('b', { kind: 'notSet' }), workspace('c', { kind: 'notSet' })],
      } as RecoveryPlan,
      {
        passkeyAvailable: async () => true,
        restore: async () => ({
          outcome: 'restored',
          results: [
            { name: 'Workspace b', outcome: 'Unconfirmed' },
            { name: 'Workspace partial', outcome: 'Committed', partialEpochKey: true },
            { name: 'Workspace c', outcome: 'not-backed-up' },
          ],
        }),
      }
    );
    const view = await mount(undefined, {}, port);
    try {
      expect(view.text).toContain('e2ee.recovery.replacingOtherDevice');
      // Read-only until the starting device finishes: no setup, passkey changes or
      // replacement actions, only restoring.
      expect(view.labels.toSorted()).toEqual([
        'e2ee.recovery.restore',
        'e2ee.recovery.restorePasskey',
      ]);
      // Restoring is this host's only next step, so the file restore leads.
      expect(view.primary).toEqual(['e2ee.recovery.restore']);
      await view.click('e2ee.recovery.restore');
      // A wait that timed out is still waiting, and an uncovered workspace is not a failure.
      expect(view.text).toContain('e2ee.recovery.restoreProgressTitle');
      expect(view.text).toContain('e2ee.recovery.restoreStatus.waiting');
      expect(view.text).toContain('e2ee.recovery.restoreStatus.partial');
      expect(view.text).toContain('e2ee.recovery.restoreStatus.partialHelp');
      expect(view.text).toContain('e2ee.recovery.restoreStatus.notBackedUp');
      expect(view.text).not.toContain('e2ee.recovery.restoreStatus.failed');
    } finally {
      view.done();
    }
  });

  it('lets restore lead when a host without a file check has nothing to set up', async () => {
    const port = fakeRecoveryPort({
      hasVault: true,
      replacing: false,
      covered: [workspace('a', { kind: 'verified', update: 1 })],
      uncovered: [workspace('b', { kind: 'notSet' })],
    } as RecoveryPlan);
    const view = await mount(undefined, {}, port);
    try {
      expect(view.labels).not.toContain('e2ee.recovery.check');
      expect(view.primary).toEqual(['e2ee.recovery.restore']);
    } finally {
      view.done();
    }
  });

  it('keeps a settled passkey removal when the list cannot be read again', async () => {
    const port = fakeRecoveryPort(
      {
        hasVault: true,
        replacing: false,
        covered: [workspace('a', { kind: 'verified', update: 1 })],
        uncovered: [],
      } as RecoveryPlan,
      {
        passkeyAvailable: async () => true,
        listPasskeys: async () => ({
          outcome: 'listed',
          passkeys: [{ entryId: 'kept', label: 'Kept passkey' }],
          pending: [{ entryId: 'stale', label: 'Stale passkey' }],
        }),
        // The removal committed, then reading the list again failed.
        removePasskey: async () => ({ outcome: 'removed' }),
      }
    );
    const view = await mount(undefined, {}, port);
    try {
      await view.clickMenuItem('passkey', 'e2ee.recovery.passkeyManage');
      expect(view.text).toContain('Kept passkey');
      await view.click('e2ee.recovery.passkeyRemoveRetry');
      expect(view.text).toContain('e2ee.recovery.passkeyRemoved');
      expect(view.text).not.toContain('e2ee.recovery.failed');
      // The old lists may no longer be true; they are dropped until read anew.
      expect(view.text).not.toContain('Kept passkey');
      expect(view.labels).not.toContain('e2ee.recovery.passkeyRemoveRetry');
      expect(await view.openMore('passkey')).toContain('e2ee.recovery.passkeyManage');
    } finally {
      view.done();
    }
  });

  it('keeps rare actions of a method in use in its menu and offers the missing ones', async () => {
    const view = await mount({
      hasVault: true,
      replaceable: true,
      replacing: false,
      methods: { hasFile: true, hasPassword: false, hasPasskey: false },
      covered: [workspace('a', { kind: 'verified', update: 1 })],
      uncovered: [],
    });
    try {
      expect(view.labels.toSorted()).toEqual([
        'e2ee.recovery.passkeyAdd',
        'e2ee.recovery.passwordSet',
      ]);
      expect(view.primary).toEqual([]);
      expect(await view.openMore('file')).toEqual(['e2ee.recovery.check', 'e2ee.recovery.replace']);
    } finally {
      view.done();
    }
  });

  it('defaults a covered file-only backup to replace, then asks for credentials in the same dialog', async () => {
    const replaceCalls: unknown[] = [];
    const view = await mount(
      {
        hasVault: true,
        replaceable: true,
        replacing: false,
        methods: { hasFile: true, hasPassword: false, hasPasskey: false },
        covered: [workspace('a', { kind: 'verified', update: 1 })],
        uncovered: [],
      },
      {
        'e2ee.replaceRecoveryVault': (input) => {
          replaceCalls.push(input);
          return { outcome: 'Committed' };
        },
      }
    );
    try {
      await view.click('e2ee.recovery.passwordSet');
      const dialog = document.querySelector('[role="alertdialog"]')!;
      expect(dialog.querySelector('[data-testid="e2ee-recovery-new-password"]')).toBeNull();
      expect(dialog.textContent).not.toContain('e2ee.recovery.replaceOldBackup');
      expect(
        dialog
          .querySelector('[data-testid="e2ee-recovery-choice-replace"]')
          ?.getAttribute('aria-checked')
      ).toBe('true');
      await act(async () => dialogButton('common.continue')!.click());
      expect(document.querySelector('[role="alertdialog"]')).toBe(dialog);
      expect(dialog.querySelector('[role="radiogroup"]')).toBeNull();
      expect(
        document.body.querySelector('[data-testid="e2ee-recovery-file-unlock-notice"]')
      ).toBeNull();
      expect(
        document.body.querySelector('[data-testid="e2ee-recovery-replace-old-backup-warning"]')
          ?.textContent
      ).toContain('e2ee.recovery.replaceOldBackup');
      expect(dialogButton('e2ee.recovery.switchReplaceSubmit')).toBeDefined();

      await act(async () => dialogButton('common.back')!.click());
      const addRadio = document.body.querySelector<HTMLButtonElement>(
        '[data-testid="e2ee-recovery-choice-add"]'
      )!;
      await act(async () => addRadio.click());
      expect(dialog.querySelector('[data-testid="e2ee-recovery-new-password"]')).toBeNull();
      await act(async () => dialogButton('common.continue')!.click());
      expect(
        document.body.querySelector('[data-testid="e2ee-recovery-replace-old-backup-warning"]')
      ).toBeNull();
      expect(
        document.body.querySelector('[data-testid="e2ee-recovery-file-unlock-notice"]')
      ).not.toBeNull();
      expect(dialogButton('e2ee.recovery.switchAddContinueFile')).toBeDefined();

      await act(async () => dialogButton('common.back')!.click());
      const replaceRadio = document.body.querySelector<HTMLButtonElement>(
        '[data-testid="e2ee-recovery-choice-replace"]'
      )!;
      await act(async () => replaceRadio.click());
      await act(async () => dialogButton('common.continue')!.click());
      await typeInput('e2ee-recovery-new-password', 'correct-horse-battery-staple');
      await typeInput('e2ee-recovery-confirm-password', 'correct-horse-battery-staple');
      await act(async () => dialogButton('e2ee.recovery.switchReplaceSubmit')!.click());
      for (let tick = 0; tick < 10; tick++) await act(async () => {});

      expect(replaceCalls).toEqual([
        {
          method: 'password',
          compromised: false,
          password: 'correct-horse-battery-staple',
        },
      ]);
    } finally {
      view.done();
    }
  });

  it('defaults to add for uncovered workspaces and only names them when confirming replacement', async () => {
    const view = await mount({
      hasVault: true,
      replaceable: true,
      replacing: false,
      methods: { hasFile: true, hasPassword: false, hasPasskey: false },
      covered: [workspace('a', { kind: 'verified', update: 1 })],
      uncovered: [workspace('b', { kind: 'notSet' })],
    });
    try {
      await view.click('e2ee.recovery.passwordSet');
      const dialog = document.querySelector('[role="alertdialog"]')!;
      expect(dialog.textContent).not.toContain('Workspace b');
      await act(async () => dialogButton('common.continue')!.click());
      expect(dialog.textContent).not.toContain('Workspace b');
      expect(dialogButton('e2ee.recovery.switchAddContinueFile')).toBeDefined();
      await act(async () => dialogButton('common.back')!.click());
      await act(async () =>
        dialog
          .querySelector<HTMLButtonElement>('[data-testid="e2ee-recovery-choice-replace"]')!
          .click()
      );
      await act(async () => dialogButton('common.continue')!.click());
      expect(dialog.textContent).toContain('e2ee.recovery.switchUncoveredWarning');
      expect(dialog.textContent).toContain('Workspace b');
      expect(dialogButton('e2ee.recovery.switchReplaceSubmit')).toBeDefined();
    } finally {
      view.done();
    }
  });

  it('keeps a passkey name and existing password in the same dialog when the default name arrives late', async () => {
    const suggested = Promise.withResolvers<string>();
    const additions: unknown[] = [];
    const view = await mount(
      {
        hasVault: true,
        replaceable: true,
        replacing: false,
        methods: { hasFile: false, hasPassword: true, hasPasskey: false },
        covered: [workspace('a', { kind: 'verified', update: 1 })],
        uncovered: [],
      },
      {
        'e2ee.recoveryPasskeyDefaultLabel': () => suggested.promise,
        'e2ee.addRecoveryPasskey': (...args) => {
          additions.push(args);
          return { outcome: 'added' };
        },
      }
    );
    try {
      await view.click('e2ee.recovery.passkeyAdd');
      const dialog = document.querySelector('[role="alertdialog"]')!;
      expect(dialog.querySelector('[data-testid="e2ee-recovery-passkey-label"]')).toBeNull();
      await act(async () => dialogButton('common.continue')!.click());
      await typeInput('e2ee-recovery-passkey-label', 'Work laptop');
      await typeInput('e2ee-recovery-unlock-password', 'existing-passphrase-123');
      await act(async () => suggested.resolve('Default name'));
      expect(dialog.textContent).toContain('e2ee.recovery.passkeyPromptsAdd');
      expect(dialog.textContent).not.toContain('e2ee.recovery.replaceOldBackup');
      await act(async () => dialogButton('e2ee.recovery.switchAddSubmit')!.click());
      expect(additions).toEqual([
        ['Work laptop', 'password', { password: 'existing-passphrase-123' }],
      ]);
      expect(view.text).toContain('e2ee.recovery.passkeyAdded');
    } finally {
      view.done();
    }
  });

  it('prompts for password when continuing a password replacement and shows abandon-only for a shell vault', async () => {
    const continueCalls: unknown[] = [];
    const passwordReplacing = await mount(
      {
        hasVault: true,
        replaceable: true,
        replacing: true,
        methods: { hasFile: true, hasPassword: false, hasPasskey: false },
        replacingMethods: { hasFile: false, hasPassword: true, hasPasskey: false },
        covered: [workspace('a', { kind: 'verified', update: 1 })],
        uncovered: [],
      },
      {
        'e2ee.continueRecoveryReplacement': (input) => {
          continueCalls.push(input);
          return { outcome: 'Committed' };
        },
      }
    );
    try {
      await passwordReplacing.click('e2ee.recovery.replaceContinue');
      expect(dialogButton('e2ee.recovery.replaceFinish')?.disabled).toBe(true);
      await typeInput('e2ee-recovery-unlock-password', 'replacement-passphrase-123');
      await act(async () => dialogButton('e2ee.recovery.replaceFinish')!.click());
      expect(passwordReplacing.text).toContain('e2ee.recovery.replaceFinished');
      expect(continueCalls).toEqual([
        {
          compromised: false,
          method: 'password',
          options: { password: 'replacement-passphrase-123' },
        },
      ]);
    } finally {
      passwordReplacing.done();
    }

    const shellReplacing = await mount({
      hasVault: true,
      replaceable: true,
      replacing: true,
      methods: { hasFile: true, hasPassword: false, hasPasskey: false },
      replacingMethods: { hasFile: false, hasPassword: false, hasPasskey: false },
      covered: [workspace('a', { kind: 'verified', update: 1 })],
      uncovered: [],
    });
    try {
      expect(shellReplacing.text).toContain('e2ee.recovery.replacingShell');
      expect(shellReplacing.labels).toEqual(['e2ee.recovery.replaceAbandon']);
    } finally {
      shellReplacing.done();
    }
  });

  it('continues with the new passkey, preserving an explicit choice to revoke first', async () => {
    let continued: unknown;
    const view = await mount(
      {
        hasVault: true,
        replaceable: true,
        replacing: true,
        methods: { hasFile: false, hasPassword: true, hasPasskey: false },
        replacingMethods: { hasFile: false, hasPassword: false, hasPasskey: true },
        covered: [workspace('a', { kind: 'verified', update: 1 })],
        uncovered: [workspace('b', { kind: 'notSet' })],
      },
      {
        'e2ee.continueRecoveryReplacement': (input) => {
          continued = input;
          return { outcome: 'Committed' };
        },
      }
    );
    try {
      await view.click('e2ee.recovery.replaceContinue');
      const dialog = document.querySelector('[role="alertdialog"]')!;
      expect(dialog.textContent).toContain('Workspace b');
      expect(dialog.querySelector('input[type="password"]')).toBeNull();
      const revoke = dialog.querySelector<HTMLButtonElement>('[role="checkbox"]')!;
      expect(revoke.getAttribute('aria-checked')).toBe('false');
      expect(dialog.textContent).toContain('e2ee.recovery.replaceContinueBody');
      expect(dialog.textContent).not.toContain('e2ee.recovery.replaceCompromisedDescription');
      await act(async () => revoke.click());
      expect(dialog.textContent).toContain('e2ee.recovery.replaceCompromisedDescription');
      expect(dialog.textContent).not.toContain('e2ee.recovery.replaceContinueBody');
      await act(async () => dialogButton('e2ee.recovery.replaceFinish')!.click());
      expect(continued).toEqual({ method: 'passkey', compromised: true });
      expect(view.text).toContain('e2ee.recovery.replaceFinished');
    } finally {
      view.done();
    }
  });

  it('keeps passkey restore directly visible on a fresh device with unknown passkey summary and hides it on non-PRF hosts', async () => {
    const freshPasskey = await mount({
      hasVault: true,
      replaceable: true,
      replacing: false,
      methods: { hasFile: false, hasPassword: false, hasPasskey: null },
      covered: [],
      uncovered: [workspace('u1', { kind: 'notSet' })],
    });
    try {
      expect(freshPasskey.labels).toContain('e2ee.recovery.restorePasskey');
      expect(freshPasskey.primary).toEqual(['e2ee.recovery.restorePasskey']);
    } finally {
      freshPasskey.done();
    }

    const nonPrf = await mount(
      {
        hasVault: true,
        replaceable: true,
        replacing: false,
        methods: { hasFile: false, hasPassword: false, hasPasskey: true },
        covered: [],
        uncovered: [workspace('u1', { kind: 'notSet' })],
      },
      { 'e2ee.recoveryPasskeyAvailable': () => false }
    );
    try {
      expect(nonPrf.labels).not.toContain('e2ee.recovery.restorePasskey');
    } finally {
      nonPrf.done();
    }
  });

  it('backs up This workspace inside the passkey creation when the host can, with no separate setup prompt', async () => {
    let planState: RecoveryPlan = {
      hasVault: false,
      replacing: false,
      covered: [workspace('a', { kind: 'notSet' })],
      uncovered: [],
    };
    const calls: unknown[] = [];
    const port = fakeRecoveryPort(planState, {
      plan: async () => planState,
      passkeyAvailable: async () => true,
      passkeyDefaultLabel: async () => 'Work Mac',
      createWithPasskey: async (label, backupWorkspaceId) => {
        calls.push(['createWithPasskey', label, backupWorkspaceId]);
        planState = {
          hasVault: true,
          replacing: false,
          methods: { hasFile: false, hasPassword: false, hasPasskey: true },
          covered: [workspace('a', { kind: 'verified', update: 1 })],
          uncovered: [],
        };
        return {
          outcome: 'created',
          vaultId: 'v'.repeat(32),
          backup: { outcome: 'Committed', recoverable: true },
        };
      },
      setupWorkspace: async (id, method) => {
        calls.push(['setupWorkspace', id, method]);
        return { outcome: 'Committed', recoverable: true };
      },
    });
    const view = await mount(undefined, {}, port, { workspaceId: 'a' });
    try {
      await view.clickId('e2ee-recovery-backup-here');
      for (let tick = 0; tick < 5; tick++) await act(async () => {});
      // Before any system sheet appears, the dialog says the passkey is confirmed twice.
      expect(document.querySelector('[data-testid="e2ee-passkey-prompts"]')?.textContent).toBe(
        'e2ee.recovery.passkeyPromptsCreate'
      );
      await act(async () => dialogButton('e2ee.recovery.createWithPasskey')!.click());
      for (let tick = 0; tick < 20; tick++) await act(async () => {});
      expect(calls).toEqual([['createWithPasskey', 'Work Mac', 'a']]);
      expect(view.text).toContain('e2ee.recovery.setupDone');
      expect(view.statuses).toEqual({ here: 'done' });
    } finally {
      view.done();
    }
  });

  it('lets the person retry after dismissing the Mac prompt without opening another picker', async () => {
    const view = await mount(
      {
        hasVault: false,
        replacing: false,
        covered: [workspace('a', { kind: 'notSet' })],
        uncovered: [],
      },
      {
        'e2ee.recoveryPasskeyDefaultLabel': () => 'Work Mac',
        'e2ee.createRecoveryVault': () => {
          throw new Error('e2ee_recovery_cancelled');
        },
      },
      undefined,
      { workspaceId: 'a' }
    );
    try {
      await view.clickId('e2ee-recovery-backup-here');
      await act(async () => dialogButton('e2ee.recovery.createWithPasskey')!.click());
      expect(document.body.textContent).not.toContain('e2ee.recovery.passkeyPhoneHelp');
      expect(view.text).not.toContain('e2ee.recovery.failed');
      await view.clickId('e2ee-recovery-backup-here');
      expect(dialogButton('e2ee.recovery.createWithPasskey')).toBeTruthy();
    } finally {
      view.done();
    }
  });

  it.each(['phone', 'password', 'file'] as const)(
    'keeps the original workspace when local passkey creation is unavailable and the person selects %s',
    async (choice) => {
      let backedUp = false;
      const view = await mount(
        () => ({
          hasVault: backedUp,
          replacing: false,
          covered: [
            workspace('a', backedUp ? { kind: 'verified', update: 1 } : { kind: 'notSet' }),
          ],
          uncovered: [],
        }),
        {
          'e2ee.recoveryPasskeyDefaultLabel': () => 'Work Mac',
          'e2ee.createRecoveryVault': (input) => {
            const request = input as { method: string; allowOtherDevice?: boolean } | undefined;
            if (request?.method === 'passkey' && !request.allowOtherDevice)
              throw new Error('e2ee_recovery_passkey-not-configured');
            const created = { outcome: 'created', vaultId: 'vault' };
            if (choice !== 'phone') {
              expect(request?.method ?? 'file').toBe(choice);
              return created;
            }
            expect(input).toEqual({
              method: 'passkey',
              label: 'Work Mac',
              backupWorkspaceId: 'a',
              allowOtherDevice: true,
            });
            backedUp = true;
            return {
              ...created,
              backup: {
                outcome: 'settled',
                results: [{ workspaceId: 'a', outcome: 'Committed', recoverable: true }],
              },
            };
          },
          'e2ee.setupWorkspaceRecovery': (id, method) => {
            expect([id, method]).toEqual(['a', choice]);
            backedUp = true;
            return { outcome: 'Committed', recoverable: true };
          },
        },
        undefined,
        { workspaceId: 'a' }
      );
      try {
        await view.clickId('e2ee-recovery-backup-here');
        await act(async () => dialogButton('e2ee.recovery.createWithPasskey')!.click());
        expect(document.body.textContent).toContain('e2ee.recovery.passkeyPhoneHelp');
        expect(view.text).not.toContain('e2ee.recovery.failed');
        expect(backedUp).toBe(false);
        if (choice === 'password') {
          await act(async () => dialogButton('e2ee.recovery.createWithPassword')!.click());
          await typeInput('e2ee-recovery-new-password', 'correct-horse-battery-staple');
          await typeInput('e2ee-recovery-confirm-password', 'correct-horse-battery-staple');
          await act(async () => dialogButton('e2ee.recovery.createWithPassword')!.click());
        } else {
          const action = choice === 'phone' ? 'e2ee.recovery.passkeyPhone' : 'e2ee.recovery.create';
          await act(async () => dialogButton(action)!.click());
        }
        expect(view.text).toContain('e2ee.recovery.setupDone');
        expect(view.statuses).toEqual({ here: 'done' });
      } finally {
        view.done();
      }
    }
  );

  it('keeps This workspace to back up when the host created the passkey vault but could not back it up', async () => {
    let planState: RecoveryPlan = {
      hasVault: false,
      replacing: false,
      covered: [workspace('a', { kind: 'notSet' })],
      uncovered: [],
    };
    const port = fakeRecoveryPort(planState, {
      plan: async () => planState,
      passkeyAvailable: async () => true,
      passkeyDefaultLabel: async () => 'Work Mac',
      createWithPasskey: async () => {
        planState = {
          hasVault: true,
          replacing: false,
          methods: { hasFile: false, hasPassword: false, hasPasskey: true },
          covered: [workspace('a', { kind: 'notSet' })],
          uncovered: [],
        };
        return {
          outcome: 'created',
          vaultId: 'v'.repeat(32),
          backup: { outcome: 'Failed', recoverable: false },
        };
      },
    });
    const view = await mount(undefined, {}, port, { workspaceId: 'a' });
    try {
      await view.clickId('e2ee-recovery-backup-here');
      for (let tick = 0; tick < 5; tick++) await act(async () => {});
      await act(async () => dialogButton('e2ee.recovery.createWithPasskey')!.click());
      for (let tick = 0; tick < 20; tick++) await act(async () => {});
      // Not "still waiting for keys": nothing is pending, the backup simply has not run.
      expect(view.text).not.toContain('e2ee.recovery.replacePending');
      expect(view.text).not.toContain('e2ee.recovery.setupDone');
      expect(document.querySelector('[data-testid="e2ee-recovery-backup-here"]')).not.toBeNull();
    } finally {
      view.done();
    }
  });

  it('chains workspace backup when creating a vault from This workspace and avoids a false ready message', async () => {
    let planState: RecoveryPlan = {
      hasVault: false,
      replacing: false,
      covered: [workspace('a', { kind: 'notSet' })],
      uncovered: [],
    };
    const calls: unknown[] = [];
    const port = fakeRecoveryPort(planState, {
      plan: async () => planState,
      passkeyAvailable: async () => false,
      createWithPasskey: null,
      createWithPassword: async (password) => {
        calls.push(['createWithPassword', password]);
        planState = {
          hasVault: true,
          replacing: false,
          methods: { hasFile: false, hasPassword: true, hasPasskey: false },
          covered: [workspace('a', { kind: 'notSet' })],
          uncovered: [],
        };
        return { outcome: 'created', vaultId: 'v'.repeat(32) };
      },
      setupWorkspace: async (id, method, options) => {
        calls.push(['setupWorkspace', id, method, options]);
        planState = {
          ...planState,
          covered: [workspace('a', { kind: 'verified', update: 1 })],
        };
        return { outcome: 'Committed', recoverable: true };
      },
    });
    const view = await mount(undefined, {}, port, { workspaceId: 'a' });
    try {
      await view.clickId('e2ee-recovery-backup-here');
      await typeInput('e2ee-recovery-new-password', 'correct-horse-battery-staple');
      await typeInput('e2ee-recovery-confirm-password', 'correct-horse-battery-staple');
      await act(async () => dialogButton('e2ee.recovery.createWithPassword')!.click());
      for (let tick = 0; tick < 20; tick++) await act(async () => {});
      expect(calls).toEqual([
        ['createWithPassword', 'correct-horse-battery-staple'],
        ['setupWorkspace', 'a', 'password', { password: 'correct-horse-battery-staple' }],
      ]);
      expect(view.text).toContain('e2ee.recovery.setupDone');
      expect(view.statuses).toEqual({ here: 'done' });
    } finally {
      view.done();
    }

    // Creating from a method row (not This workspace) must not flash a ready message while unbacked up.
    let methodPlan: RecoveryPlan = {
      hasVault: false,
      replacing: false,
      covered: [workspace('a', { kind: 'notSet' })],
      uncovered: [],
    };
    const methodPort = fakeRecoveryPort(methodPlan, {
      plan: async () => methodPlan,
      passkeyAvailable: async () => false,
      createWithPasskey: null,
      createWithPassword: async () => {
        methodPlan = {
          hasVault: true,
          replacing: false,
          methods: { hasFile: false, hasPassword: true, hasPasskey: false },
          covered: [workspace('a', { kind: 'notSet' })],
          uncovered: [],
        };
        return { outcome: 'created', vaultId: 'v'.repeat(32) };
      },
    });
    const methodView = await mount(undefined, {}, methodPort, { workspaceId: 'a' });
    try {
      await methodView.click('e2ee.recovery.createWithPassword');
      await typeInput('e2ee-recovery-new-password', 'correct-horse-battery-staple');
      await typeInput('e2ee-recovery-confirm-password', 'correct-horse-battery-staple');
      await act(async () => dialogButton('e2ee.recovery.createWithPassword')!.click());
      for (let tick = 0; tick < 20; tick++) await act(async () => {});
      expect(methodView.text).toContain('e2ee.recovery.createdNeedsBackup');
      expect(methodView.text).not.toContain('e2ee.recovery.createdPassword');
    } finally {
      methodView.done();
    }
  });

  it('updates vault mode immediately after file creation while plan refresh is pending so Back up uses the file and never opens passkey creation', async () => {
    const firstRefreshStarted = Promise.withResolvers<void>();
    const firstRefresh = Promise.withResolvers<RecoveryPlan>();
    const secondRefreshStarted = Promise.withResolvers<void>();
    const secondRefresh = Promise.withResolvers<RecoveryPlan>();
    let planCall = 0;
    const calls: unknown[] = [];
    const port = fakeRecoveryPort(
      {
        hasVault: false,
        replacing: false,
        covered: [workspace('a', { kind: 'notSet' })],
        uncovered: [],
      },
      {
        plan: async () => {
          planCall += 1;
          if (planCall === 1) {
            return {
              hasVault: false,
              replacing: false,
              covered: [workspace('a', { kind: 'notSet' })],
              uncovered: [],
            };
          }
          if (planCall === 2) {
            firstRefreshStarted.resolve();
            return firstRefresh.promise;
          }
          if (planCall === 3) {
            secondRefreshStarted.resolve();
            return secondRefresh.promise;
          }
          return {
            hasVault: true,
            replacing: false,
            methods: { hasFile: true, hasPassword: false, hasPasskey: false },
            covered: [workspace('a', { kind: 'verified', update: 1 })],
            uncovered: [],
          };
        },
        passkeyAvailable: async () => true,
        passkeyDefaultLabel: async () => {
          calls.push(['passkeyDefaultLabel']);
          return 'Work Mac';
        },
        createWithPasskey: async (label, backupWorkspaceId) => {
          calls.push(['createWithPasskey', label, backupWorkspaceId]);
          return { outcome: 'created', vaultId: 'p'.repeat(32) };
        },
        create: async () => {
          calls.push(['create']);
          return { outcome: 'created', vaultId: 'v'.repeat(32) };
        },
        setupWorkspace: async (id, method) => {
          calls.push(['setupWorkspace', id, method]);
          return { outcome: 'Committed', recoverable: true };
        },
      }
    );
    const view = await mount(undefined, {}, port, { workspaceId: 'a' });
    try {
      const createFileButton = document.body.querySelector<HTMLButtonElement>(
        'button[aria-label="e2ee.recovery.create"]'
      )!;
      await act(async () => {
        createFileButton.click();
      });
      await firstRefreshStarted.promise;
      for (let tick = 0; tick < 5; tick++) await act(async () => {});

      const backupHereAfterCreate = document.querySelector<HTMLButtonElement>(
        '[data-testid="e2ee-recovery-backup-here"]'
      )!;
      expect(view.text).toContain('e2ee.recovery.createdNeedsBackup');
      // The file counts as verified once it was opened, not when it was saved.
      expect(view.text).not.toContain('e2ee.recovery.methodVerified');
      expect(backupHereAfterCreate.disabled).toBe(false);

      await act(async () => {
        backupHereAfterCreate.click();
      });
      await secondRefreshStarted.promise;
      for (let tick = 0; tick < 5; tick++) await act(async () => {});
      expect(document.body.querySelector('[role="alertdialog"]')).toBeNull();
      expect(document.body.textContent).not.toContain('e2ee.recovery.passkeyNameTitle');
      expect(calls).toEqual([['create'], ['setupWorkspace', 'a', 'file']]);
      expect(view.text).toContain('e2ee.recovery.setupDone');
      expect(view.text).toContain('e2ee.recovery.methodVerified');

      // Resolving the earlier stale refresh must not revert mode back to 'none'.
      await act(async () => {
        firstRefresh.resolve({
          hasVault: false,
          replacing: false,
          covered: [workspace('a', { kind: 'notSet' })],
          uncovered: [],
        });
      });
      for (let tick = 0; tick < 5; tick++) await act(async () => {});

      // Even after result is setupDone and secondRefresh is still pending, Back up still uses the file.
      await view.clickId('e2ee-recovery-backup-here');
      expect(document.body.querySelector('[role="alertdialog"]')).toBeNull();
      expect(document.body.textContent).not.toContain('e2ee.recovery.passkeyNameTitle');
      expect(calls).toEqual([
        ['create'],
        ['setupWorkspace', 'a', 'file'],
        ['setupWorkspace', 'a', 'file'],
      ]);
      expect(view.statuses).toEqual({ here: 'done' });
      expect(document.querySelector('[data-testid="e2ee-recovery-backup-here"]')).toBeNull();
    } finally {
      firstRefresh.resolve({
        hasVault: true,
        replacing: false,
        methods: { hasFile: true, hasPassword: false, hasPasskey: false },
        covered: [workspace('a', { kind: 'verified', update: 1 })],
        uncovered: [],
      });
      secondRefresh.resolve({
        hasVault: true,
        replacing: false,
        methods: { hasFile: true, hasPassword: false, hasPasskey: false },
        covered: [workspace('a', { kind: 'verified', update: 1 })],
        uncovered: [],
      });
      view.done();
    }
  });

  it('shows an action error and re-enables controls immediately while the plan refresh is still pending', async () => {
    const refreshStarted = Promise.withResolvers<void>();
    const pendingRefresh = Promise.withResolvers<RecoveryPlan>();
    let planCall = 0;
    const port = fakeRecoveryPort(
      {
        hasVault: true,
        replacing: false,
        methods: { hasFile: true, hasPassword: false, hasPasskey: false },
        covered: [workspace('a', { kind: 'notSet' })],
        uncovered: [],
      },
      {
        plan: async () => {
          planCall += 1;
          if (planCall === 1) {
            return {
              hasVault: true,
              replacing: false,
              methods: { hasFile: true, hasPassword: false, hasPasskey: false },
              covered: [workspace('a', { kind: 'notSet' })],
              uncovered: [],
            };
          }
          refreshStarted.resolve();
          return pendingRefresh.promise;
        },
        setupWorkspace: async () => {
          throw new Error('e2ee_recovery_authentication');
        },
      }
    );
    const view = await mount(undefined, {}, port, { workspaceId: 'a' });
    try {
      const backupButton = document.querySelector<HTMLButtonElement>(
        '[data-testid="e2ee-recovery-backup-here"]'
      )!;
      await act(async () => {
        backupButton.click();
      });
      await refreshStarted.promise;
      for (let tick = 0; tick < 5; tick++) await act(async () => {});

      const backupButtonAfterError = document.querySelector<HTMLButtonElement>(
        '[data-testid="e2ee-recovery-backup-here"]'
      )!;
      expect(view.text).toContain('e2ee.recovery.wrongFile');
      expect(backupButtonAfterError.disabled).toBe(false);
      expect(backupButtonAfterError.textContent).not.toContain('e2ee.recovery.backingUp');
    } finally {
      pendingRefresh.resolve({
        hasVault: true,
        replacing: false,
        methods: { hasFile: true, hasPassword: false, hasPasskey: false },
        covered: [workspace('a', { kind: 'notSet' })],
        uncovered: [],
      });
      view.done();
    }
  });

  it('still runs chained workspace backup after unmounting while password vault creation is in flight', async () => {
    const createStarted = Promise.withResolvers<void>();
    const creation = Promise.withResolvers<
      { outcome: 'cancelled' } | { outcome: 'created'; vaultId: string }
    >();
    const setupCalls: unknown[] = [];
    const port = fakeRecoveryPort(
      {
        hasVault: false,
        replacing: false,
        covered: [workspace('a', { kind: 'notSet' })],
        uncovered: [],
      },
      {
        passkeyAvailable: async () => false,
        createWithPasskey: null,
        createWithPassword: async () => {
          createStarted.resolve();
          return creation.promise;
        },
        setupWorkspace: async (id, method, options) => {
          setupCalls.push([id, method, options]);
          return { outcome: 'Committed', recoverable: true };
        },
      }
    );
    const view = await mount(undefined, {}, port, { workspaceId: 'a' });
    let unmounted = false;
    try {
      await view.clickId('e2ee-recovery-backup-here');
      await typeInput('e2ee-recovery-new-password', 'correct-horse-battery-staple');
      await typeInput('e2ee-recovery-confirm-password', 'correct-horse-battery-staple');
      await act(async () => dialogButton('e2ee.recovery.createWithPassword')!.click());
      await createStarted.promise;

      unmounted = true;
      view.done();

      await act(async () => {
        creation.resolve({ outcome: 'created', vaultId: 'v'.repeat(32) });
      });
      for (let tick = 0; tick < 10; tick++) await act(async () => {});

      expect(setupCalls).toEqual([['a', 'password', { password: 'correct-horse-battery-staple' }]]);
    } finally {
      creation.resolve({ outcome: 'cancelled' });
      if (!unmounted) view.done();
    }
  });

  it('Home stops asking for recovery as soon as the backup completes in Settings', async () => {
    let planState: RecoveryPlan = {
      hasVault: true,
      replacing: false,
      methods: { hasFile: true, hasPassword: false, hasPasskey: false },
      covered: [workspace('a', { kind: 'notSet' })],
      uncovered: [],
    };
    const port = fakeRecoveryPort(planState, {
      plan: async () => planState,
      setupWorkspace: async () => {
        planState = {
          ...planState,
          covered: [workspace('a', { kind: 'verified', update: 1 })],
        };
        return { outcome: 'Committed', recoverable: true };
      },
    });
    const store = createStore();
    store.set(e2eeRecoveryVaultEnabledAtom, true);
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <Provider store={store}>
            <E2eeRecoveryHostContext.Provider value={{ port }}>
              <E2eeSetupCard
                workspaceId="a"
                workspaceName="Alpha"
                accountId="acc-1"
                devices={null}
                role={null}
                agents={null}
                agentsNeeded={false}
                onSetUpRecovery={() => {}}
              />
              <RecoverySectionPlacementContext value={{ workspaceId: 'a', ledgerDevices: null }}>
                <RecoveryVaultSection accountId="acc-1" />
              </RecoverySectionPlacementContext>
            </E2eeRecoveryHostContext.Provider>
          </Provider>
        );
      });
      for (let tick = 0; tick < 20; tick++) await act(async () => {});
      expect(container.querySelector('[data-testid="e2ee-setup-recovery"]')).not.toBeNull();
      await act(async () =>
        container
          .querySelector<HTMLButtonElement>('[data-testid="e2ee-recovery-backup-here"]')!
          .click()
      );
      for (let tick = 0; tick < 20; tick++) await act(async () => {});
      expect(container.querySelector('[data-testid="e2ee-setup-card"]')).toBeNull();
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('hides dead-end backup buttons on a non-passkey device viewing a passkey-only vault and supports unified replacement', async () => {
    const replaceCalls: unknown[] = [];
    const beginCalls: unknown[] = [];
    const port = fakeRecoveryPort(
      {
        hasVault: true,
        replacing: false,
        methods: { hasFile: false, hasPassword: false, hasPasskey: true },
        covered: [
          workspace('a', { kind: 'notSet' }),
          workspace('b', { kind: 'notSet' }),
          workspace('c', { kind: 'notSet' }),
        ],
        uncovered: [],
      },
      {
        passkeyAvailable: async () => false,
        createWithPasskey: null,
        createWithPassword: async () => ({ outcome: 'created', vaultId: 'v'.repeat(32) }),
        securityEvents: async () => [
          { id: 'ev-1', kind: 'personal_device_recovered', occurredAt: 1000 },
        ],
        replacement: {
          begin: async () => {
            beginCalls.push('begin');
            return { outcome: 'begun' };
          },
          finish: async () => ({ outcome: 'Committed' }),
          replace: async (input) => {
            replaceCalls.push(input);
            return { outcome: 'Committed' };
          },
          continue: async () => ({ outcome: 'Committed' }),
          abandon: async () => ({ outcome: 'Committed' }),
        },
      }
    );
    const view = await mount(undefined, {}, port, { workspaceId: 'a' });
    try {
      expect(document.querySelector('[data-testid="e2ee-recovery-backup-here"]')).toBeNull();
      expect(document.querySelector('[data-testid="e2ee-recovery-backup-all"]')).toBeNull();
      expect(
        document.querySelector('[data-testid="e2ee-recovery-passkey-unavailable"]')
      ).not.toBeNull();
      expect(view.text).toContain('e2ee.recovery.passkeyOnlyBackupUnavailable');

      // Security Activity "Wasn't you?" opens unified replacement with compromised: true.
      await view.click('e2ee.recovery.eventNotMe');
      await act(async () => dialogButton('common.continue')!.click());
      expect(document.body.textContent).toContain('e2ee.recovery.replaceCompromisedDescription');
      expect(
        document.body.querySelector('[data-testid="e2ee-recovery-replace-old-backup-warning"]')
          ?.textContent
      ).toContain('e2ee.recovery.replaceOldBackup');
      await typeInput('e2ee-recovery-new-password', 'new-secure-password-123');
      await typeInput('e2ee-recovery-confirm-password', 'new-secure-password-123');
      await act(async () => dialogButton('e2ee.recovery.switchReplaceSubmit')!.click());
      for (let tick = 0; tick < 20; tick++) await act(async () => {});
      expect(beginCalls).toEqual([]);
      expect(replaceCalls).toEqual([
        { method: 'password', compromised: true, password: 'new-secure-password-123' },
      ]);
    } finally {
      view.done();
    }

    // Revoked workspace "Replace" supports passkey/password vaults via unified replace (compromised: false).
    const revokedReplaceCalls: unknown[] = [];
    const revokedPort = fakeRecoveryPort(
      {
        hasVault: true,
        replacing: false,
        methods: { hasFile: false, hasPassword: true, hasPasskey: false },
        covered: [workspace('a', { kind: 'revoked' })],
        uncovered: [],
      },
      {
        passkeyAvailable: async () => false,
        createWithPassword: async () => ({ outcome: 'created', vaultId: 'v'.repeat(32) }),
        replacement: {
          begin: async () => {
            throw new Error('must not call legacy begin');
          },
          finish: async () => ({ outcome: 'Committed' }),
          replace: async (input) => {
            revokedReplaceCalls.push(input);
            return { outcome: 'Committed' };
          },
          continue: async () => ({ outcome: 'Committed' }),
          abandon: async () => ({ outcome: 'Committed' }),
        },
      }
    );
    const revokedView = await mount(undefined, {}, revokedPort, { workspaceId: 'a' });
    try {
      await revokedView.clickId('e2ee-recovery-replace-here');
      await act(async () => dialogButton('common.continue')!.click());
      expect(
        document.body.querySelector('[data-testid="e2ee-recovery-replace-old-backup-warning"]')
          ?.textContent
      ).toContain('e2ee.recovery.replaceOldBackup');
      await typeInput('e2ee-recovery-new-password', 'fresh-password-4567');
      await typeInput('e2ee-recovery-confirm-password', 'fresh-password-4567');
      await act(async () => dialogButton('e2ee.recovery.switchReplaceSubmit')!.click());
      for (let tick = 0; tick < 20; tick++) await act(async () => {});
      expect(revokedReplaceCalls).toEqual([
        { method: 'password', compromised: false, password: 'fresh-password-4567' },
      ]);
    } finally {
      revokedView.done();
    }
  });

  it('keeps password inputs intact when async submit fails and clears them on close or success', async () => {
    let failReplace = true;
    const view = await mount(
      {
        hasVault: true,
        replaceable: true,
        replacing: false,
        methods: { hasFile: true, hasPassword: false, hasPasskey: false },
        covered: [workspace('a', { kind: 'verified', update: 1 })],
        uncovered: [],
      },
      {
        'e2ee.replaceRecoveryVault': () => {
          if (failReplace) throw new Error('e2ee_recovery_unavailable');
          return { outcome: 'Committed' };
        },
      }
    );
    try {
      await view.click('e2ee.recovery.passwordSet');
      const replaceRadio = document.body.querySelector<HTMLButtonElement>(
        '[data-testid="e2ee-recovery-choice-replace"]'
      )!;
      await act(async () => replaceRadio.click());
      await act(async () => dialogButton('common.continue')!.click());
      await typeInput('e2ee-recovery-new-password', 'keep-this-password-1');
      await typeInput('e2ee-recovery-confirm-password', 'keep-this-password-1');
      await act(async () => dialogButton('e2ee.recovery.switchReplaceSubmit')!.click());
      for (let tick = 0; tick < 10; tick++) await act(async () => {});
      expect(
        document.body.querySelector<HTMLInputElement>('[data-testid="e2ee-recovery-new-password"]')
          ?.value
      ).toBe('keep-this-password-1');
      expect(
        document.body.querySelector<HTMLInputElement>(
          '[data-testid="e2ee-recovery-confirm-password"]'
        )?.value
      ).toBe('keep-this-password-1');

      failReplace = false;
      await act(async () => dialogButton('e2ee.recovery.switchReplaceSubmit')!.click());
      for (let tick = 0; tick < 10; tick++) await act(async () => {});
      expect(document.body.querySelector('[data-testid="e2ee-recovery-new-password"]')).toBeNull();
    } finally {
      view.done();
    }

    let failCreate = true;
    const createView = await mount(
      {
        hasVault: false,
        replaceable: true,
        replacing: false,
        covered: [],
        uncovered: [],
      },
      {
        'e2ee.createRecoveryVault': () => {
          if (failCreate) throw new Error('e2ee_recovery_unavailable');
          return { outcome: 'created', vaultId: 'a'.repeat(32) };
        },
      }
    );
    try {
      await createView.click('e2ee.recovery.createWithPassword');
      await typeInput('e2ee-recovery-new-password', 'create-password-1234');
      await typeInput('e2ee-recovery-confirm-password', 'create-password-1234');
      await act(async () => dialogButton('e2ee.recovery.createWithPassword')!.click());
      for (let tick = 0; tick < 10; tick++) await act(async () => {});
      expect(
        document.body.querySelector<HTMLInputElement>('[data-testid="e2ee-recovery-new-password"]')
          ?.value
      ).toBe('create-password-1234');

      failCreate = false;
      await act(async () => dialogButton('e2ee.recovery.createWithPassword')!.click());
      for (let tick = 0; tick < 10; tick++) await act(async () => {});
      expect(document.body.querySelector('[data-testid="e2ee-recovery-new-password"]')).toBeNull();
    } finally {
      createView.done();
    }
  });
});

describe('encrypted workspace settings entry failures', () => {
  it('states what happened and offers the one step that helps', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const opened: unknown[] = [];
    const retried: unknown[] = [];
    const render = (error: unknown) =>
      act(async () =>
        root.render(
          <E2eeSecurityPanel
            error={error}
            onUpdate={() => {}}
            onRetry={() => retried.push(error)}
            onOpen={(target) => opened.push(target)}
          />
        )
      );
    const button = (label: string) =>
      [...container.querySelectorAll('button')].find((b) => b.textContent === label);
    try {
      // A lost identity is repaired from the encryption settings.
      await render('e2ee_missing-binding');
      expect(container.textContent).toContain('e2ee.security.error.identity.title');
      const settingsButtons = [...container.querySelectorAll('button')].filter(
        (b) => b.textContent === 'e2ee.security.openSettings'
      );
      // One way there, in the card; the status row does not repeat it.
      expect(settingsButtons).toHaveLength(1);
      expect(container.textContent).not.toContain('e2ee.security.identityMissing');
      await act(async () => settingsButtons[0]!.click());
      expect(opened).toEqual(['encryption']);
      // A conflict only needs another look.
      await render('e2ee_management_conflict');
      await act(async () => button('e2ee.failure.action.refresh')!.click());
      expect(retried).toEqual(['e2ee_management_conflict']);
      await render({ _tag: 'PersonalHostError', code: 'unauthorized' });
      expect(container.textContent).toContain('e2ee.security.error.manager.title');
      expect(button('e2ee.failure.action.refresh')).toBeUndefined();
      await render(new Error('e2ee_device_revoked'));
      expect(container.textContent).toContain('e2ee.security.error.revoked.title');
      expect(button('e2ee.failure.action.refresh')).toBeUndefined();
      await render({ _tag: 'PersonalHostError', code: 'network' });
      expect(container.textContent).toContain('e2ee.security.error.network.title');
      expect(button('e2ee.failure.action.refresh')).toBeDefined();
      // Restarting is the person's step; the card offers no button that cannot do it.
      await render('e2ee_restart-required');
      expect(container.textContent).toContain('e2ee.security.error.restart.title');
      expect(button('e2ee.failure.action.refresh')).toBeUndefined();
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });
});

describe('encrypted workspace settings', () => {
  let root: Root,
    container: HTMLDivElement,
    store: ReturnType<typeof createStore>,
    platform: PlatformProvider;
  let state: E2eeManagementState, fail: boolean, signed: boolean;
  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    store = createStore();
    fail = signed = false;
    navigation.target = null;
    store.set(currentWorkspaceSlugAtom, 'workspace');
    state = {
      epoch: 0,
      rotationRequired: true,
      updatePending: false,
      mayRotate: true,
      devices: [
        {
          key: 'ab'.repeat(32),
          kind: 'machine',
          machineId: 'synthetic-machine',
          self: false,
          mayRevoke: true,
        },
      ],
    };
    platform = {
      ...TEST_CLOUD_PLATFORM,
      cloudApi: { ...TEST_CLOUD_PLATFORM.cloudApi, useAction: () => async () => undefined },
      identity: {
        ...TEST_CLOUD_PLATFORM.identity,
        session: createStaticStore({
          status: 'authenticated' as const,
          user: { id: 'account', name: 'Synthetic', email: 'synthetic@example.test' },
        }),
      },
      e2eeWorkspaces: {
        runtime: {
          status: async () => ({
            deviceKind: 'personal',
            memberRole: 'owner',
            hasDeviceCredential: true,
          }),
          managementState: async () => state,
          updateKeys: async () => {
            if (fail) throw new Error('e2ee_management_retry');
            signed = true;
            state = { ...state, epoch: 1, rotationRequired: false, updatePending: false };
          },
          revokeDevice: async (_workspace: string, key: string) => {
            state = {
              ...state,
              devices: state.devices.filter((device) => device.key !== key),
              rotationRequired: true,
            };
          },
          refresh: async () => ({}),
        },
      },
    } as unknown as PlatformProvider;
    store.set(workspaceContentModeAtom, {
      accountId: 'account',
      workspaceSlug: 'workspace',
      workspaceId: 'workspace',
      descriptor: {
        workspaceId: 'workspace',
        contentMode: 'e2ee',
        contentModeVersion: 1,
        genesisHash: '11'.repeat(32),
        cryptoOrgId: '11'.repeat(32),
        activation: 'control-only',
      },
    });
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  const render = (
    surface: 'workspace' | 'members' | 'encryption' = 'workspace',
    host: ComponentProps<typeof E2eeRecoveryHostContext.Provider>['value'] = null
  ) =>
    act(async () =>
      root.render(
        <Provider store={store}>
          <PlatformContext.Provider value={platform}>
            <E2eeRecoveryHostContext.Provider value={host}>
              <E2eeSettingsIcon />
              <WorkspaceSettings surface={surface} />
            </E2eeRecoveryHostContext.Provider>
          </PlatformContext.Provider>
        </Provider>
      )
    );
  const settingsTarget = () => ({
    open: store.get(settingsDialogOpenAtom),
    tab: store.get(settingsActiveTabAtom),
    section: store.get(settingsEncryptionSectionAtom),
  });
  const click = async (key: string) => {
    const button = [...document.body.querySelectorAll('button')].find(
      (node) => node.textContent === key
    );
    if (!button) throw new Error(`missing ${key}`);
    await act(async () => button.click());
  };
  const page = () => document.body.textContent ?? '';
  it.each(['plan', 'failure'] as const)(
    'drops the previous account recovery %s as soon as the account changes',
    async (shown) => {
      // Account B's answer has not arrived yet: nothing from account A may stay.
      const answers: Record<string, (account: string) => Promise<unknown>> = {
        'e2ee.recoveryReplacementPlan': async (account) => {
          if (account !== 'account') return new Promise(() => {});
          if (shown === 'failure') throw new Error('e2ee_recovery_unavailable');
          return {
            hasVault: true,
            replaceable: true,
            replacing: false,
            covered: [{ id: 'workspace', name: 'Open', status: { kind: 'notSet' } }],
            uncovered: [],
          };
        },
        'e2ee.recentAccountSecurityEvents': async () => [],
        'e2ee.recoveryPasskeyAvailable': async () => false,
      };
      let account = 'account';
      vi.stubGlobal('ipc', {
        invoke: (channel: string) => answers[channel]?.(account) ?? Promise.resolve(undefined),
        on: () => () => {},
      });
      store.set(developerModeEnabledAtom, true);
      store.set(e2eeRecoveryVaultEnabledAtom, true);
      try {
        await render('encryption');
        for (let tick = 0; tick < 5; tick++) await act(async () => {});
        const previous =
          shown === 'plan' ? 'e2ee.recovery.state.missing' : 'e2ee.recovery.planFailed';
        expect(page()).toContain(previous);

        account = 'account-b';
        platform = {
          ...platform,
          identity: {
            ...platform.identity,
            session: createStaticStore({
              status: 'authenticated' as const,
              user: { id: 'account-b', name: 'Other', email: 'other@example.test' },
            }),
          },
        } as PlatformProvider;
        const mode = store.get(workspaceContentModeAtom)!;
        store.set(workspaceContentModeAtom, { ...mode, accountId: 'account-b' });
        await render('encryption');
        for (let tick = 0; tick < 5; tick++) await act(async () => {});
        expect(page()).not.toContain(previous);
      } finally {
        vi.unstubAllGlobals();
      }
    }
  );

  it('opens pairing, not the device list, when this device needs authorization', async () => {
    store.set(settingsDialogOpenAtom, true);
    const revoked = async () => {
      throw new Error('e2ee_device_revoked');
    };
    Object.assign(platform.e2eeWorkspaces!, { describe: revoked, history: revoked });
    Object.assign(platform.e2eeWorkspaces!.runtime!, { open: revoked, close: async () => {} });
    await render('encryption');
    for (let tick = 0; tick < 10; tick++) await act(async () => {});
    const authorize = document.querySelector<HTMLButtonElement>(
      '[data-failure-kind="approval-required"] [data-failure-action="devices"]'
    );
    await act(async () => authorize!.click());
    expect(navigation.target).toEqual({
      to: '/workspace/e2ee/$workspaceId',
      params: { workspaceId: 'workspace' },
      search: { blocked: true },
    });
    expect(store.get(settingsDialogOpenAtom)).toBe(false);
  });

  it('tells a host without recovery controls where to set recovery up instead of an empty section', async () => {
    store.set(developerModeEnabledAtom, true);
    store.set(e2eeRecoveryVaultEnabledAtom, true);
    await render('encryption');
    expect(page()).toContain('e2ee.console.recoveryUnavailable');
  });

  it('explains instead of showing an empty section when desktop recovery is switched off', async () => {
    // Desktop IPC exists, but the renderer switch is off: no vault call may happen and the
    // section still explains itself, with no shortcut that promises a setup.
    store.set(developerModeEnabledAtom, true);
    store.set(e2eeRecoveryVaultEnabledAtom, false);
    const channels: string[] = [];
    vi.stubGlobal('ipc', {
      invoke: async (channel: string) => {
        channels.push(channel);
        return undefined;
      },
      on: () => () => {},
    });
    try {
      await render('encryption');
      for (let tick = 0; tick < 5; tick++) await act(async () => {});
      expect(page()).toContain('e2ee.console.recoveryUnavailable');
      expect(channels.filter((channel) => channel.startsWith('e2ee.recovery'))).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("shows a browser-shaped host's own recovery section for the current account", async () => {
    const host = {
      Section: ({ accountId }: { accountId?: string | null }) => (
        <p>host recovery for {accountId}</p>
      ),
    };
    await render('encryption', host);
    expect(page()).toContain('host recovery for account');
    expect(page()).not.toContain('e2ee.console.recoveryUnavailable');
  });

  // The hosted Web app asks for consent first, so it wraps the shared section in its own.
  it.each(['port', 'wrapped section'] as const)(
    "leads with this workspace's backup over a browser-shaped host's %s",
    async (shape) => {
      store.set(developerModeEnabledAtom, true);
      store.set(e2eeRecoveryVaultEnabledAtom, true);
      const port = fakeRecoveryPort({
        hasVault: true,
        replacing: false,
        covered: [{ id: 'workspace', name: 'Host workspace', status: { kind: 'notSet' } }],
        uncovered: [],
      });
      const Section = ({ accountId }: { accountId?: string | null }) => (
        <E2eeRecoveryHostContext.Provider value={{ port }}>
          <RecoveryVaultSection accountId={accountId} />
        </E2eeRecoveryHostContext.Provider>
      );
      await render('encryption', shape === 'port' ? { port } : { Section });
      for (let tick = 0; tick < 5; tick++) await act(async () => {});
      expect(page()).toContain('e2ee.recovery.state.missing');
      expect(document.querySelector('[data-testid="e2ee-recovery-backup-here"]')).not.toBeNull();
      expect(page()).not.toContain('e2ee.console.recoveryUnavailable');
    }
  );

  it('follows recovery that another device sets up, from the ledger', async () => {
    vi.useFakeTimers();
    try {
      store.set(e2eeRecoveryVaultEnabledAtom, true);
      const mine = { cryptoUserId: 'me', machineId: null, mayRevoke: true };
      const self = { ...mine, key: 'aa', kind: 'personal' as const, self: true };
      state = { ...state, devices: [self] };
      const plan: RecoveryPlan = {
        hasVault: false,
        replacing: false,
        covered: [{ id: 'workspace', name: 'Open', status: { kind: 'notSet' } }],
        uncovered: [],
      };
      let set = false;
      const port = fakeRecoveryPort(plan, { plan: async () => ({ ...plan, hasVault: set }) });
      await render('encryption', { port });
      for (let tick = 0; tick < 5; tick++) await act(async () => {});
      expect(page()).toContain('e2ee.recovery.state.missing');

      set = true;
      state = {
        ...state,
        devices: [self, { ...mine, key: 'bb', kind: 'recovery', self: false }],
      };
      await act(() => vi.advanceTimersByTimeAsync(15_000));
      expect(page()).toContain('e2ee.recovery.state.unconfirmed');
      expect(page()).not.toContain('e2ee.recovery.state.done');
    } finally {
      vi.useRealTimers();
    }
  });

  it('offers recovery on the full-screen page of a workspace that cannot be opened', async () => {
    const port = fakeRecoveryPort({
      hasVault: true,
      replacing: false,
      covered: [],
      uncovered: [{ id: 'workspace', name: 'Locked workspace' }],
    });
    const standalonePlatform = {
      ...platform,
      e2eeWorkspaces: {
        ...platform.e2eeWorkspaces,
        describe: async () => ({
          workspaceId: 'workspace',
          contentMode: 'e2ee' as const,
          contentModeVersion: 1 as const,
          genesisHash: '11'.repeat(32),
          cryptoOrgId: '11'.repeat(32),
          activation: 'control-only' as const,
        }),
        history: async () => ({
          workspaceId: 'workspace',
          genesisHash: '11'.repeat(32),
          records: [],
          checkpoint: { length: 0, headHash: null },
          nextCursor: null,
        }),
        runtime: {
          ...platform.e2eeWorkspaces!.runtime,
          open: async () => ({
            workspaceId: 'workspace',
            genesisHash: '11'.repeat(32),
            length: 0,
            headHash: null,
            deviceKind: 'personal' as const,
            hasDeviceCredential: true,
            hasCurrentKey: true,
            memberRole: 'owner' as const,
          }),
          close: async () => {},
          recordCreated: async () => {},
          ledgerView: async () => {
            throw new Error('skip');
          },
        },
      },
    } as unknown as PlatformProvider;
    await act(async () =>
      root.render(
        <Provider store={store}>
          <PlatformContext.Provider value={standalonePlatform}>
            <E2eeRecoveryHostContext.Provider value={{ port }}>
              <E2eeWorkspaceConsole
                workspaceId="workspace"
                presentation="page"
                blocked
                initialTab="recovery"
              />
            </E2eeRecoveryHostContext.Provider>
          </PlatformContext.Provider>
        </Provider>
      )
    );
    for (let tick = 0; tick < 15; tick++) await act(async () => {});
    expect(page()).toContain('e2ee.recovery.restore');
    expect(navigation.target).toBeNull();
  });

  // A host whose management state does not report a running command, as on Web and mobile.
  it('keeps a running key replacement busy on every settings page after leaving and returning', async () => {
    const attempts: PromiseWithResolvers<void>[] = [];
    platform.e2eeWorkspaces!.runtime!.updateKeys = () => {
      attempts.push(Promise.withResolvers<void>());
      return attempts.at(-1)!.promise;
    };
    state = { ...state, rotationRequired: true };
    const settle = async () => {
      for (let tick = 0; tick < 5; tick++) await act(async () => {});
    };
    const reopen = async (surface: 'workspace' | 'encryption') => {
      await act(async () => root.render(null));
      await render(surface);
      await settle();
    };
    const button = (key: string) =>
      [...document.body.querySelectorAll('button')].find((node) => node.textContent === key);
    await reopen('encryption');
    await click('e2ee.security.complete');
    for (const surface of ['encryption', 'workspace'] as const) {
      await reopen(surface);
      expect(button('e2ee.security.updating')?.disabled).toBe(true);
      expect(button('e2ee.security.complete')).toBeUndefined();
    }
    // It fails while no page shows it: the next visit says why and can start again.
    await act(async () => root.render(null));
    await act(async () => attempts[0]!.reject(new Error('e2ee_management_unauthorized')));
    await reopen('encryption');
    expect(document.querySelector('[data-security-error]')).not.toBeNull();
    await click('e2ee.security.complete');
    expect(attempts).toHaveLength(2);
    // Another device replaced the key meanwhile: the old failure says nothing any more.
    await act(async () => root.render(null));
    await act(async () => attempts[1]!.reject(new Error('e2ee_management_unauthorized')));
    state = { ...state, rotationRequired: false };
    await reopen('encryption');
    expect(document.querySelector('[data-security-error]')).toBeNull();
  });

  describe('Members page over the verified ledger', () => {
    const guest = 'b3'.repeat(16);
    let removed: typeof ledgerVector.records;
    beforeAll(async () => {
      removed = [
        ...ledgerVector.records,
        await appendVectorRecord(ledgerVector.records, await vectorSigner('owner'), {
          _tag: 'RemoveMember',
          membershipId: Result.getOrThrow(Bytes.membershipId(new Uint8Array(16).fill(0xb3))),
        }),
      ];
      // Verifying signatures is slow; do it once per ledger, outside the timed cases.
      for (const records of [ledgerVector.records, removed])
        verified.set(records, verifyRecords(records));
    });
    const verifyRecords = (records: typeof ledgerVector.records) => {
      const decode = (value: string) => Uint8Array.from(Buffer.from(value, 'hex'));
      const last = records.at(-1)!;
      const view = Result.getOrThrow(
        verifyLedger({
          anchor: Result.getOrThrow(Bytes.genesisHash(decode(ledgerVector.anchor))),
          records: records.map((record) => decode(record.hex)),
          checkpoint: { head: hashRecordBytes(decode(last.hex)), length: records.length },
        })
      );
      const saved = Result.getOrThrow(exportVerifiedState(view));
      return { saved, epoch: view.inspectState().epoch };
    };
    const verified = new Map<typeof ledgerVector.records, ReturnType<typeof verifyRecords>>();
    const ledgerOf = (workspaceId: string, records: typeof ledgerVector.records) => {
      const last = records.at(-1)!;
      const { saved, epoch } = verified.get(records)!;
      return {
        recordsHex: records.map((record) => record.hex),
        stateHex: Buffer.from(saved.bytes).toString('hex'),
        status: {
          workspaceId,
          genesisHash: ledgerVector.anchor,
          headHash: last.hash,
          length: records.length,
          stateDigest: Buffer.from(saved.stateDigest.toBytes()).toString('hex'),
          position: `p1:${workspaceId}:${records.length}:source:0`,
          epoch: epoch.number,
          rotationRequired: epoch.rotationRequired,
          deviceKind: 'personal' as const,
          hasDeviceCredential: true,
          hasCurrentKey: true,
          continuityPending: false,
          memberRole: 'owner' as const,
        },
      };
    };
    const mountMembers = (
      initial: typeof ledgerVector.records,
      memberRole: 'owner' | 'admin' = 'owner',
      ownerRemovalRotatesKey = false
    ) => {
      localStorage.clear();
      const ledgers = new Map<string, ReturnType<typeof ledgerOf>>();
      const ledger = (id: string) => {
        const view = ledgers.get(id) ?? ledgerOf(id, initial);
        return { ...view, status: { ...view.status, memberRole } };
      };
      const replacements: ({ workspaceId: string } & PromiseWithResolvers<void>)[] = [];
      const reads: { gate?: Promise<void> } = {};
      const members = {
        ...platform,
        e2eeWorkspaces: {
          describe: async ({ workspaceId }: { workspaceId: string }) => ({
            workspaceId,
            contentMode: 'e2ee',
            contentModeVersion: 1,
            genesisHash: ledgerVector.anchor,
            cryptoOrgId: ledgerVector.anchor,
            activation: 'control-only',
          }),
          history: async ({ workspaceId }: { workspaceId: string }) => {
            const { genesisHash, length, headHash, position } = ledger(workspaceId).status;
            return {
              workspaceId,
              genesisHash,
              checkpoint: { length, headHash },
              startIndex: length,
              recordsHex: [],
              nextCursor: null,
              position,
            };
          },
          runtime: {
            recordCreated: async () => {},
            open: async (id: string) => ledger(id).status,
            close: async () => {},
            status: async (id: string) => ledger(id).status,
            ingestLedgerRecords: async (id: string) => ledger(id).status,
            ledgerView: async (id: string) => {
              await reads.gate;
              return ledger(id);
            },
            setMemberRole: async () => {},
            ownerRemovalRotatesKey,
            removeMember: async (id: string, target: string) => {
              if (target !== guest) throw new Error('unexpected removal target');
              ledgers.set(id, ledgerOf(id, removed));
            },
            updateKeys: (workspaceId: string) => {
              const attempt = Promise.withResolvers<void>();
              replacements.push({ workspaceId, ...attempt });
              return attempt.promise;
            },
          },
        },
      } as unknown as PlatformProvider;
      const show = async (workspaceId: string) => {
        await act(async () =>
          root.render(
            <Provider store={store}>
              <PlatformContext.Provider value={members}>
                <E2eeWorkspaceConsole workspaceId={workspaceId} presentation="members" />
              </PlatformContext.Provider>
            </Provider>
          )
        );
        for (let tick = 0; tick < 20; tick++) await act(async () => {});
      };
      return { show, replacements, reads };
    };
    const byId = (id: string) => document.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);

    it('still shows a key replacement running after switching to another workspace and back', async () => {
      const { show, replacements } = mountMembers(removed);
      await show('a');
      await act(async () => byId('e2ee-rotation-required-rotate')!.click());
      await show('b');
      expect(byId('e2ee-rotation-required-rotate')).not.toBeNull();
      await show('a');
      expect(page()).toContain('e2ee.members.rotateRetrying');
      expect(byId('e2ee-rotation-required-rotate')).toBeNull();
      expect(byId('e2ee-member-rotate-retry')!.disabled).toBe(true);
      expect(replacements.map((attempt) => attempt.workspaceId)).toEqual(['a']);
    });

    const openGuestRemoval = async () => {
      await act(async () =>
        document
          .querySelector<HTMLButtonElement>(
            `[data-testid="e2ee-member-manage"][data-membership-id="${guest}"]`
          )!
          .click()
      );
      await act(async () => byId('e2ee-member-remove')!.click());
    };

    it('explains automatic key replacement to the owner on an atomic runtime before confirmation', async () => {
      const { show } = mountMembers(ledgerVector.records, 'owner', true);
      await show('a');
      await openGuestRemoval();
      expect(byId('e2ee-member-remove-dialog')?.textContent).toContain(
        'e2ee.members.removeEffectRotate'
      );
      expect(byId('e2ee-member-remove-rotate')).toBeNull();
      expect(byId('e2ee-member-remove-confirm')?.disabled).toBe(false);
    });

    it.each([
      ['owner', false, true],
      ['owner', false, false],
      ['admin', true, true],
      ['admin', true, false],
    ] as const)(
      'honors %s removal with ownerRemovalRotatesKey=%s and checkbox=%s across a delayed reload',
      async (actor, atomic, checked) => {
        const { show, replacements, reads } = mountMembers(ledgerVector.records, actor, atomic);
        await show('a');
        await openGuestRemoval();
        const checkbox = byId('e2ee-member-remove-rotate')!;
        expect(checkbox.getAttribute('aria-checked')).toBe('true');
        expect(byId('e2ee-member-remove-dialog')?.textContent).not.toContain(
          'e2ee.members.removeEffectRotate'
        );
        if (!checked) await act(async () => checkbox.click());
        const reload = Promise.withResolvers<void>();
        reads.gate = reload.promise;
        await act(async () => byId('e2ee-member-remove-confirm')!.click());
        await act(async () => reload.resolve());
        for (let tick = 0; tick < 20; tick++) await act(async () => {});
        expect(document.querySelector(`[data-membership-id="${guest}"]`)).toBeNull();
        expect(replacements.map((attempt) => attempt.workspaceId)).toEqual(checked ? ['a'] : []);
        if (checked) expect(page()).toContain('e2ee.members.rotateRetrying');
        else expect(byId('e2ee-rotation-required-rotate')).not.toBeNull();
      }
    );
  });

  const renderSharing = () =>
    act(async () =>
      root.render(
        <Provider store={store}>
          <PlatformContext.Provider value={platform}>
            <E2eeMachineSharingSettings
              machineId="synthetic-machine"
              projects={[{ id: 'project-a', name: 'Project A' }]}
            />
          </PlatformContext.Provider>
        </Provider>
      )
    );
  it('uses host ownership for the sharing surface and drops it immediately on account mismatch', async () => {
    platform.e2eeWorkspaces!.runtime!.readMachineSharing = async () => ({
      machineId: 'synthetic-machine',
      generation: '55'.repeat(32),
      ownerMembershipId: '11'.repeat(16),
      head: { revision: 3, digest: '33'.repeat(32) },
      sharedWithTeam: false,
      projects: [],
      canManage: false,
      signer: '44'.repeat(32),
      needsResign: false,
      deniedReason: 'e2ee_machine_not_shared',
    });
    await renderSharing();
    expect(container.textContent).toContain('e2ee.machineSharing.notOwned');
    expect(container.textContent).toContain('v3');
    expect(container.querySelectorAll('[role=switch]')).toHaveLength(0);
    const current = store.get(workspaceContentModeAtom)!;
    await act(async () =>
      store.set(workspaceContentModeAtom, { ...current, accountId: 'other-account' })
    );
    expect(container.textContent).toBe('');
  });
  it.each([false, true])(
    'keeps only owner-signed sharing in the device pane (local: %s)',
    async (isLocal) => {
      let shared = false;
      const writes: unknown[] = [];
      const generation = '55'.repeat(32);
      platform.e2eeWorkspaces!.runtime!.readMachineSharing = async () => ({
        machineId: 'synthetic-machine',
        generation,
        ownerMembershipId: '11'.repeat(16),
        head: { revision: shared ? 4 : 3, digest: '33'.repeat(32) },
        sharedWithTeam: shared,
        projects: [],
        canManage: true,
        signer: '44'.repeat(32),
        needsResign: false,
      });
      platform.e2eeWorkspaces!.runtime!.updateMachineSharing = async (
        _workspace,
        machine,
        selectedGeneration,
        requestId,
        change
      ) => {
        expect(machine).toBe('synthetic-machine');
        expect(selectedGeneration).toBe(generation);
        expect(requestId).toMatch(/^[0-9a-f]{32}$/);
        writes.push(change);
        if (change.kind === 'machine') shared = change.sharedWithTeam;
        return { status: 'saved', requestId };
      };
      await act(async () =>
        root.render(
          <Provider store={store}>
            <PlatformContext.Provider value={platform}>
              <MachineDetailPane
                {...({
                  machine: {
                    id: 'synthetic-machine',
                    name: 'Remote',
                    os: 'linux',
                    sessions: [],
                    raceLimits: {},
                  },
                  mode: 'devices',
                  isLocal,
                  isOwn: true,
                  configs: [],
                  ownerName: null,
                  sharedWithTeam: false,
                  canDelete: false,
                  onRename: async () => {},
                  onDelete: async () => {},
                  onAddConfig: () => {},
                  onEditConfig: () => {},
                  onSharedWithTeamChange: async () => {
                    throw new Error('ordinary sharing must stay closed');
                  },
                } as never)}
                footer={<E2eeMachineSharingSettings machineId="synthetic-machine" projects={[]} />}
              />
            </PlatformContext.Provider>
          </Provider>
        )
      );
      const toggle = () => container.querySelector<HTMLButtonElement>('[role="switch"]');
      expect(container.querySelectorAll('[role="switch"]')).toHaveLength(1);
      expect(toggle()).not.toBeNull();
      await act(async () => toggle()!.click());
      expect(writes).toEqual([{ kind: 'machine', sharedWithTeam: true }]);
      expect(toggle()?.getAttribute('aria-checked')).toBe('true');
      expect(container.textContent).toContain('v4');
      await act(async () => toggle()!.click());
      expect(shared).toBe(false);
      expect(writes).toHaveLength(2);
      expect(container.textContent).not.toContain('Restart daemon');
    }
  );
  it('keeps the sharing switch steady while it re-reads in the background', async () => {
    let answer: ((view: unknown) => void) | undefined;
    const view = {
      machineId: 'synthetic-machine',
      generation: '55'.repeat(32),
      ownerMembershipId: '11'.repeat(16),
      head: { revision: 2, digest: '33'.repeat(32) },
      sharedWithTeam: true,
      projects: [],
      sessions: [],
      canManage: true,
      signer: '44'.repeat(32),
      needsResign: false,
    };
    let first = true;
    platform.e2eeWorkspaces!.runtime!.readMachineSharing = async () => {
      if (first) {
        first = false;
        return view;
      }
      return (await new Promise((resolve) => {
        answer = resolve;
      })) as typeof view;
    };
    await renderSharing();
    const toggle = () => container.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(toggle().getAttribute('aria-checked')).toBe('true');
    // The switch already says shared; no badge repeats it.
    expect(container.textContent).not.toContain('e2ee.machineSharing.state.shared');
    // Refreshing is a diagnostic step inside the technical details, not a page action.
    const details = container.querySelector('[data-testid="machine-sharing-details"]');
    expect(details?.textContent).toContain('e2ee.machineSharing.refresh');
    // A focus re-read in flight neither locks the switch nor shows progress.
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(answer).toBeDefined();
    expect(toggle().disabled).toBe(false);
    expect(container.querySelector('[aria-busy="true"]')).toBeNull();
    await act(async () => answer!(view));
  });
  it('puts Refresh next to the message when the sharing policy cannot be read', async () => {
    platform.e2eeWorkspaces!.runtime!.readMachineSharing = async () => {
      throw new Error('e2ee_machine_sharing_unavailable');
    };
    await renderSharing();
    for (let tick = 0; tick < 5; tick++) await act(async () => {});
    const refresh = [...container.querySelectorAll('button')].filter(
      (button) => button.textContent === 'e2ee.machineSharing.refresh'
    );
    // Visible as the next step, not hidden in the collapsed technical details.
    expect(refresh).toHaveLength(1);
    expect(refresh[0]!.closest('[data-testid="machine-sharing-details"]')).toBeNull();
  });
  it('drops an unknown sharing intent when the verified machine generation changes', async () => {
    let generation = '55'.repeat(32);
    let shared = false;
    const writes: { generation: string; requestId: string }[] = [];
    platform.e2eeWorkspaces!.runtime!.readMachineSharing = async () => ({
      machineId: 'synthetic-machine',
      generation,
      ownerMembershipId: '11'.repeat(16),
      head: null,
      sharedWithTeam: shared,
      projects: [],
      canManage: true,
      signer: null,
      needsResign: false,
    });
    platform.e2eeWorkspaces!.runtime!.updateMachineSharing = async (
      _workspace,
      _machine,
      selectedGeneration,
      requestId,
      change
    ) => {
      writes.push({ generation: selectedGeneration, requestId });
      if (writes.length === 1) return { status: 'pending', requestId };
      if (change.kind === 'machine') shared = change.sharedWithTeam;
      return { status: 'saved', requestId };
    };
    await renderSharing();
    await act(async () => container.querySelector<HTMLButtonElement>('[role="switch"]')!.click());
    expect(shared).toBe(false);
    expect(container.textContent).toContain('e2ee.machineSharing.issue.pending');
    generation = '66'.repeat(32);
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(container.textContent).toContain('e2ee.machineSharing.issue.generation');
    expect(container.textContent).not.toContain('e2ee.machineSharing.retry');
    expect(writes).toHaveLength(1);
    await act(async () => container.querySelector<HTMLButtonElement>('[role="switch"]')!.click());
    expect(writes[1]?.generation).toBe(generation);
    expect(writes[1]?.requestId).not.toBe(writes[0]?.requestId);
    expect(shared).toBe(true);
  });
  it('notifies sharing listeners after save and wires add/remove folder actions', async () => {
    let shared = false;
    let notified = 0;
    const removed: string[] = [];
    let added = 0;
    const unsubscribe = subscribeE2eeMachineSharingChanges('account', 'workspace', () => {
      notified += 1;
    });
    try {
      platform.e2eeWorkspaces!.runtime!.readMachineSharing = async () => ({
        machineId: 'synthetic-machine',
        generation: '55'.repeat(32),
        ownerMembershipId: '11'.repeat(16),
        head: { revision: shared ? 2 : 1, digest: '33'.repeat(32) },
        sharedWithTeam: shared,
        projects: ['stale-project'],
        sessions: [],
        canManage: true,
        signer: '44'.repeat(32),
        needsResign: false,
      });
      platform.e2eeWorkspaces!.runtime!.updateMachineSharing = async (
        _workspace,
        _machine,
        _generation,
        requestId,
        change
      ) => {
        if (change.kind === 'machine') shared = change.sharedWithTeam;
        return { status: 'saved', requestId };
      };
      await act(async () =>
        root.render(
          <Provider store={store}>
            <PlatformContext.Provider value={platform}>
              <E2eeMachineSharingSettings
                machineId="synthetic-machine"
                projects={[{ id: 'connected-project', name: 'Connected', rootPath: '/repo' }]}
                onAddFolder={() => {
                  added += 1;
                }}
                onRemoveProject={(project) => {
                  removed.push(project.id);
                }}
              />
            </PlatformContext.Provider>
          </Provider>
        )
      );
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="machine-sharing-toggle"]')!
          .click();
      });
      expect(notified).toBe(1);
      const addButton = Array.from(container.querySelectorAll('button')).find((btn) =>
        btn.textContent?.includes('settings.machines.addFolder')
      );
      expect(addButton).toBeDefined();
      await act(async () => addButton!.click());
      expect(added).toBe(1);
      const removeButtons = container.querySelectorAll<HTMLButtonElement>(
        'button[aria-label="settings.machines.unlinkFolder"]'
      );
      expect(removeButtons).toHaveLength(1);
      await act(async () => removeButtons[0]!.click());
      expect(removed).toEqual(['connected-project']);
    } finally {
      unsubscribe();
    }
  });
  it('localizes MachineForkConflictBanner strings using e2ee.machineSharing.forkConflict keys', async () => {
    const runtime = {
      requestMachineListForkConflicts: async () => ({
        ok: true as const,
        result: {
          type: 'machine/list-fork-conflicts' as const,
          targetMachineDeviceId: 'dev-1',
          conflicts: [
            {
              conflictSignerDeviceId: 'signer-1',
              conflictPosition: 3,
              localHead: 'aaa',
              claimedHead: 'bbb',
              recordedAt: 1,
            },
          ],
        },
      }),
      resolveMachinePendingForkConflicts: async () => ({
        resumed: true,
        pendingOwnerConflicts: 0,
      }),
    };
    await act(async () =>
      root.render(
        <MachineForkConflictBanner machineId="synthetic-machine" workspaceRuntime={runtime} />
      )
    );
    expect(container.textContent).toContain('e2ee.machineSharing.forkConflict.title');
    expect(container.textContent).toContain('e2ee.machineSharing.forkConflict.detail');
    expect(container.textContent).toContain('e2ee.machineSharing.forkConflict.resolve');
  });
  it('explains missing mobile policy support without pretending that a sharing host exists', async () => {
    await renderSharing();
    expect(container.textContent).toContain('e2ee.machineSharing.issue.unsupported');
    expect(container.querySelector('[role="switch"]')).toBeNull();
    expect(container.textContent).not.toContain('e2ee.machineSharing.issue.unavailable');
  });
  it('does not open sharing ports for an ordinary workspace', async () => {
    platform.e2eeWorkspaces!.runtime!.readMachineSharing = async () => {
      throw new Error('ordinary settings opened a crypto port');
    };
    store.set(workspaceContentModeAtom, null);
    await renderSharing();
    expect(container.textContent).toBe('');
  });
  it('shows custody guidance on refresh failure while keeping verified management state visible', async () => {
    let available = false;
    const runtime = platform.e2eeWorkspaces!.runtime!;
    platform.e2eeWorkspaces!.runtime = {
      ...runtime,
      refresh: async (...args) => {
        if (!available) throw Object.assign(new Error('Device storage'), { code: 'storage' });
        return runtime.refresh(...args);
      },
    };
    await render();
    expect(container.textContent).toContain('e2ee.security.error.storage.title');
    expect(container.textContent).toContain('e2ee.security.complete');
    available = true;
    await click('e2ee.failure.action.refresh');
    expect(container.textContent).not.toContain('e2ee.security.error.storage.title');
  });

  it('waits for an explicit click, keeps retry and device rows after failure, then completes and clears the badge', async () => {
    let managementStateReads = 0;
    let refreshReads = 0;
    const baseRuntime = platform.e2eeWorkspaces!.runtime!;
    platform.e2eeWorkspaces!.runtime = {
      ...baseRuntime,
      managementState: async (workspace) => {
        managementStateReads++;
        return baseRuntime.managementState!(workspace);
      },
      refresh: async (workspace, options) => {
        refreshReads++;
        return baseRuntime.refresh!(workspace, options);
      },
    };
    await render();
    expect(managementStateReads).toBe(2);
    expect(refreshReads).toBe(2);
    expect(signed).toBe(false);
    expect(container.querySelector('[role=status]')).not.toBeNull();
    fail = true;
    await click('e2ee.security.complete');
    expect(managementStateReads).toBe(4);
    expect(refreshReads).toBe(2);
    expect(container.textContent).toContain('e2ee.security.error.retry.title');
    await render('encryption');
    await act(async () =>
      (document.querySelector('[data-testid="e2ee-device-details"]') as HTMLButtonElement).click()
    );
    expect(page()).toContain('synthetic-machine');
    expect(signed).toBe(false);
    fail = false;
    const complete = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'e2ee.security.complete'
    )!;
    await act(async () => complete.click());
    expect(signed).toBe(true);
    expect(managementStateReads).toBe(6);
    expect(refreshReads).toBe(2);
    expect(container.textContent).toContain('e2ee.security.current');
    expect(container.querySelector('[role=status]')).toBeNull();
  });
  it('shows delegation when no eligible manager exists and permits the separate revoke action', async () => {
    state = { ...state, mayRotate: false };
    await render();
    expect(container.textContent).toContain('e2ee.security.useManager');
    expect(container.querySelector('[role=status]')).toBeNull();
    await render('encryption');
    await click('e2ee.security.revoke');
    expect(page()).not.toContain('synthetic-machine');
    expect(signed).toBe(false);
  });
  it('keeps a continuation action after the epoch committed but installation/ack is pending', async () => {
    state = { ...state, rotationRequired: false, updatePending: true };
    await render();
    expect(container.textContent).toContain('e2ee.security.complete');
    expect(container.querySelector('[role=status]')).not.toBeNull();
  });
  it('shows an update another window is running as busy, not as an action that would refuse', async () => {
    state = { ...state, updatePending: true, updateInProgress: true };
    await render();
    expect(container.textContent).toContain('e2ee.security.updating');
    expect(container.textContent).not.toContain('e2ee.security.complete');
    const update = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'e2ee.security.updating'
    );
    expect(update?.disabled).toBe(true);
    await render('encryption');
    const revoke = [...document.body.querySelectorAll('button')].find(
      (button) => button.textContent === 'e2ee.security.revoke'
    );
    expect(revoke?.disabled).toBe(true);
  });
  it('sends each General entry to the settings page that owns it', async () => {
    state = { ...state, rotationRequired: false };
    platform.e2eeWorkspaces!.runtime!.inspectAccountPairing = async () => null;
    platform.e2eeWorkspaces!.runtime!.memberJoinRequests = async () =>
      ({ items: [{ source: 'link', state: 'pending' }] }) as never;
    await render();
    for (let tick = 0; tick < 5; tick++) await act(async () => {});
    expect(container.textContent).toContain('ordinary settings');
    expect(container.textContent).toContain('e2ee.security.joinRequests');
    for (const [label, tab, section] of [
      ['e2ee.security.addDevice', 'encryption', 'devices'],
      ['e2ee.security.openSettings', 'encryption', null],
      ['e2ee.security.review', 'people', null],
      ['danger zone transfer', 'people', null],
    ] as const) {
      store.set(settingsDialogOpenAtom, false);
      await click(label);
      expect(settingsTarget()).toEqual({ open: true, tab, section });
    }
    expect(navigation.target).toBeNull();
  });
  it('lists the devices on the encryption page', async () => {
    await render('encryption');
    expect(
      document.body.querySelector(
        `[data-testid="e2ee-device-details"][data-device-key="${'ab'.repeat(32)}"]`
      )
    ).not.toBeNull();
  });
  it('falls back to the account list while the verified members cannot be read', async () => {
    await render('members');
    expect(page()).toContain('account list');
    expect(document.querySelector('[data-testid="e2ee-member"]')).toBeNull();
  });
  it('reuses the settings badge for a pending link request and clears it after approval', async () => {
    vi.useFakeTimers();
    try {
      state = { ...state, rotationRequired: false };
      let pending = true;
      platform.e2eeWorkspaces!.runtime!.memberJoinRequests = async () =>
        ({
          items: pending ? [{ source: 'link', state: 'pending' }] : [],
        }) as never;
      await render();
      expect(container.querySelector('[role=status]')).not.toBeNull();
      pending = false;
      await act(async () => vi.advanceTimersByTimeAsync(15_000));
      expect(container.querySelector('[role=status]')).toBeNull();
      expect(signed).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
  it('does not let a late invitation queue result mark a different workspace', async () => {
    state = { ...state, rotationRequired: false };
    const late =
      Promise.withResolvers<
        Awaited<
          ReturnType<
            NonNullable<import('@lody/platform').E2eeWorkspaceRuntime['memberJoinRequests']>
          >
        >
      >();
    platform.e2eeWorkspaces!.runtime!.memberJoinRequests = async (workspaceId) =>
      workspaceId === 'workspace' ? late.promise : ({ items: [] } as never);
    await render();
    const mode = store.get(workspaceContentModeAtom)!;
    await act(async () =>
      store.set(workspaceContentModeAtom, {
        ...mode,
        workspaceId: 'other',
        workspaceSlug: 'other',
        descriptor: { ...mode.descriptor!, workspaceId: 'other' },
      } as typeof mode)
    );
    await act(async () => late.resolve({ items: [{ source: 'link', state: 'pending' }] } as never));
    expect(container.querySelector('[role=status]')).toBeNull();
  });
  it('drops late native facts from the previous workspace', async () => {
    const late = Promise.withResolvers<E2eeManagementState>();
    const original = state;
    platform.e2eeWorkspaces!.runtime!.managementState = async (workspaceId) =>
      workspaceId === 'workspace' ? late.promise : { ...state, rotationRequired: false };
    await render();
    const mode = store.get(workspaceContentModeAtom)!;
    await act(async () =>
      store.set(workspaceContentModeAtom, {
        ...mode,
        workspaceId: 'other',
        workspaceSlug: 'other',
        descriptor: { ...mode.descriptor!, workspaceId: 'other' },
      } as typeof mode)
    );
    expect(container.textContent).toContain('e2ee.security.current');
    await act(async () => late.resolve(original));
    expect(container.textContent).toContain('e2ee.security.current');
    expect(container.querySelector('[role=status]')).toBeNull();
  });
  it('refreshes the ledger before showing a rotation requested on another device', async () => {
    state = { ...state, rotationRequired: false };
    platform.e2eeWorkspaces!.runtime!.refresh = async () => {
      state = { ...state, rotationRequired: true };
      return {} as never;
    };
    await render();
    expect(container.querySelector('[role=status]')).not.toBeNull();
    expect(container.textContent).toContain('e2ee.security.complete');
    expect(signed).toBe(false);
  });
  it('shows the encrypted status row directly before management state settles instead of flashing identityMissing', async () => {
    const pending = Promise.withResolvers<E2eeManagementState>();
    platform.e2eeWorkspaces!.runtime!.managementState = () => pending.promise;
    await render();
    expect(container.textContent).toContain('e2ee.security.current');
    expect(container.textContent).not.toContain('e2ee.security.identityMissing');
    expect(container.querySelector('[data-testid="e2ee-security-add-device"]')).not.toBeNull();
    await act(async () => pending.reject(new Error('e2ee_management_retry')));
    expect(container.textContent).toContain('e2ee.security.current');
    expect(container.textContent).not.toContain('e2ee.security.identityMissing');
    expect(container.textContent).toContain('e2ee.security.error.retry.title');
  });
  it('ordinary workspaces show ordinary settings and never access a management port', async () => {
    platform.e2eeWorkspaces!.runtime!.managementState = async () => {
      throw new Error('ordinary must never query crypto');
    };
    platform.e2eeWorkspaces!.runtime!.memberJoinRequests = async () => {
      throw new Error('ordinary must never query member requests');
    };
    store.set(workspaceContentModeAtom, null);
    await render();
    expect(container.textContent).toBe('ordinary settings');
    expect(container.querySelector('[role=status]')).toBeNull();
  });
  it('redirects plaintext workspaces away from /settings/encryption to workspace settings', async () => {
    navigation.target = null;
    store.set(currentWorkspaceSlugAtom, 'plain-team');
    store.set(workspaceContentModeAtom, {
      accountId: 'account',
      workspaceSlug: 'plain-team',
      workspaceId: 'plain-id',
      descriptor: {
        workspaceId: 'plain-id',
        contentMode: 'plaintext',
        contentModeVersion: 1,
      },
    } as never);
    await render('encryption');
    expect(navigation.target).toEqual({
      to: '/$workspaceName/settings/workspace',
      params: { workspaceName: 'plain-team' },
      replace: true,
    });
    expect(container.textContent).toContain('ordinary settings');
  });
});

it.each([true, false, undefined])(
  'keeps the last personal device until loss of access is confirmed (recovery available: %s)',
  async (recoveryDeviceAvailable) => {
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const revoked: { key: string; confirmed: boolean }[] = [];
    const openedRecovery: number[] = [];
    const rotated: string[] = [];
    try {
      await act(async () =>
        root.render(
          <E2eeDevicesPanel
            workspaceName="Alpha Team"
            state={{
              epoch: 1,
              rotationRequired: false,
              mayRotate: true,
              updatePending: false,
              devices: [
                {
                  key: 'ab'.repeat(32),
                  kind: 'personal',
                  machineId: null,
                  self: true,
                  mayRevoke: true,
                  mayRevokeAndRotate: true,
                  requiresRecoveryConfirmation: true,
                  recoveryDeviceAvailable,
                },
              ],
            }}
            onRetry={() => {}}
            onOpenRecovery={() => openedRecovery.push(1)}
            onRevokeAndRotate={(key) => rotated.push(key)}
            onRevoke={(key, confirmation) => {
              revoked.push({ key, confirmed: confirmation?.confirmedRecoveryOnly === true });
            }}
          />
        )
      );
      const remove = container.querySelector(
        '[data-testid="e2ee-device-revoke"]'
      ) as HTMLButtonElement;
      await act(async () => remove.click());
      expect(revoked).toEqual([]);
      const dialog = document.querySelector('[data-testid="e2ee-last-personal-confirm"]');
      expect(dialog?.textContent).toContain(
        recoveryDeviceAvailable === true
          ? 'e2ee.security.lastPersonalWarning'
          : 'e2ee.security.lastPersonalNoRecovery'
      );
      expect(document.querySelector('[data-testid="e2ee-device-revoke-rotate-action"]')).toBeNull();
      const cancel = [...document.body.querySelectorAll('button')].find(
        (button) => button.textContent === 'common.cancel'
      )!;
      await act(async () => cancel.click());
      expect(revoked).toEqual([]);

      await act(async () => remove.click());
      if (recoveryDeviceAvailable === true) {
        await act(async () =>
          (
            document.querySelector('[data-testid="e2ee-last-personal-revoke"]') as HTMLButtonElement
          ).click()
        );
        expect(revoked).toEqual([{ key: 'ab'.repeat(32), confirmed: true }]);
      } else {
        const setupBtn = document.querySelector(
          '[data-testid="e2ee-last-personal-setup-recovery"]'
        ) as HTMLButtonElement;
        expect(setupBtn).not.toBeNull();
        expect(setupBtn.textContent).toBe('e2ee.security.setupRecoveryFirst');
        expect(document.querySelector('[data-testid="e2ee-last-personal-revoke"]')).toBeNull();

        await act(async () => setupBtn.click());
        expect(openedRecovery).toEqual([1]);
        expect(revoked).toEqual([]);

        await act(async () => remove.click());
        await act(async () =>
          (
            document.querySelector(
              '[data-testid="e2ee-last-personal-proceed"]'
            ) as HTMLButtonElement
          ).click()
        );
        const revokeBtn = document.querySelector(
          '[data-testid="e2ee-last-personal-revoke"]'
        ) as HTMLButtonElement;
        const input = document.querySelector(
          '[data-testid="e2ee-last-personal-workspace-input"]'
        ) as HTMLInputElement;
        expect(revokeBtn.disabled).toBe(true);

        const setInputValue = (value: string) => {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
          setter.call(input, value);
          input.dispatchEvent(new Event('input', { bubbles: true }));
        };
        await act(async () => setInputValue('Wrong Name'));
        expect(revokeBtn.disabled).toBe(true);
        await act(async () => revokeBtn.click());
        expect(revoked).toEqual([]);

        await act(async () => setInputValue('Alpha Team'));
        expect(revokeBtn.disabled).toBe(false);
        await act(async () => revokeBtn.click());
        expect(revoked).toEqual([{ key: 'ab'.repeat(32), confirmed: true }]);
        expect(rotated).toEqual([]);
      }
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  }
);

describe('authorized device identities', () => {
  it('names devices from workspace notes, never server labels, and revokes the chosen one', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    const revoked: string[] = [];
    const device = {
      key: 'aa'.repeat(32),
      deviceId: '1a'.repeat(32),
      cryptoUserId: 'owner-a',
      kind: 'personal' as const,
      machineId: null,
      self: true,
      mayRevoke: true,
    };
    const unnamed = {
      ...device,
      key: 'bb'.repeat(32),
      deviceId: '2b'.repeat(32),
      self: false,
      cryptoUserId: 'owner-b',
    };
    const state = {
      epoch: 1,
      rotationRequired: false,
      updatePending: false,
      mayRotate: true,
      devices: [device, unnamed],
    };
    try {
      await act(async () =>
        root.render(
          <E2eeDevicesPanel
            state={state}
            directory={{
              workspaceId: 'w',
              profiles: [{ cryptoUserId: 'owner-a', name: 'Alice\u2069\u202e', image: null }],
              devices: [
                { signingPublicKey: device.key, profile: { client: 'mobile', model: 'Spoof' } },
                { signingPublicKey: unnamed.key, profile: { client: 'desktop', name: 'Spoof' } },
              ],
            }}
            notes={
              new Map([
                [
                  device.deviceId,
                  { label: 'Synthetic phone · iOS 26.0', approvedAt: 1765366020000 },
                ],
              ])
            }
            onRevoke={(key) => revoked.push(key)}
            onRetry={() => {}}
          />
        )
      );
      expect(container.textContent).toContain('Alice · Synthetic phone');
      expect(container.textContent).not.toMatch(/\p{Cf}/u);
      const avatars = container.querySelectorAll('[data-testid="e2ee-device-owner-avatar"]');
      expect(avatars[0]?.textContent).toBe('A');
      expect(avatars[1]?.querySelector('svg')).not.toBeNull();
      expect(avatars[1]?.textContent).not.toContain('A');
      expect(container.textContent).toContain('iOS 26.0');
      expect(container.textContent?.match(/e2ee\.deviceIdentity\.approvedAt/g)).toHaveLength(1);
      expect(container.textContent).toContain('e2ee.security.thisDevice');
      expect(container.textContent).toContain(
        'e2ee.deviceIdentity.ownerUnknown · e2ee.deviceIdentity.personal'
      );
      // A missing profile is explained once, inside the row's details.
      expect(container.textContent).not.toContain('e2ee.deviceIdentity.detailsUnavailable');
      expect(container.textContent).not.toContain('Spoof');
      await act(async () =>
        (container.querySelector('[data-testid="e2ee-device-revoke"]') as HTMLButtonElement).click()
      );
      expect(revoked).toEqual([]);
      expect(document.querySelector('[data-testid="e2ee-revoke-self-warning"]')).not.toBeNull();
      const confirmed = document.querySelector('[data-testid="e2ee-device-note-identity"]');
      expect(confirmed?.textContent).toContain('Synthetic phone · iOS 26.0');
      expect(confirmed?.textContent).toContain('1a1a1a1a');
      await act(async () =>
        (
          document.querySelector(
            '[data-testid="e2ee-device-revoke-confirm-action"]'
          ) as HTMLButtonElement
        ).click()
      );
      expect(revoked).toEqual([device.key]);
      const detail = container.querySelector(
        '[data-testid="e2ee-device-details"]'
      ) as HTMLButtonElement;
      expect(detail.textContent).toBe('e2ee.deviceIdentity.identifier · 1a1a1a1a');
      expect(detail.querySelector('span > span')).toBeNull();
      await act(async () => detail.click());
      expect(container.textContent).toContain(device.deviceId);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('falls back to workspaceId when workspaceName is empty for irreversible last-personal revocation', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    const revoked: { key: string; confirmed: boolean }[] = [];
    try {
      await act(async () =>
        root.render(
          <E2eeDevicesPanel
            workspaceId="ws-fallback-id"
            workspaceName="   "
            state={{
              epoch: 1,
              rotationRequired: false,
              mayRotate: true,
              updatePending: false,
              devices: [
                {
                  key: 'ab'.repeat(32),
                  kind: 'personal',
                  machineId: null,
                  self: true,
                  mayRevoke: true,
                  requiresRecoveryConfirmation: true,
                  recoveryDeviceAvailable: false,
                },
              ],
            }}
            onRetry={() => {}}
            onRevoke={(key, confirmation) => {
              revoked.push({ key, confirmed: confirmation?.confirmedRecoveryOnly === true });
            }}
          />
        )
      );
      await act(async () =>
        (container.querySelector('[data-testid="e2ee-device-revoke"]') as HTMLButtonElement).click()
      );
      await act(async () =>
        (
          document.querySelector('[data-testid="e2ee-last-personal-proceed"]') as HTMLButtonElement
        ).click()
      );
      const revokeBtn = document.querySelector(
        '[data-testid="e2ee-last-personal-revoke"]'
      ) as HTMLButtonElement;
      const input = document.querySelector(
        '[data-testid="e2ee-last-personal-workspace-input"]'
      ) as HTMLInputElement;
      expect(revokeBtn.disabled).toBe(true);
      const setInputValue = (value: string) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
        setter.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      };
      await act(async () => setInputValue('wrong-id'));
      expect(revokeBtn.disabled).toBe(true);
      await act(async () => setInputValue('ws-fallback-id'));
      expect(revokeBtn.disabled).toBe(false);
      await act(async () => revokeBtn.click());
      expect(revoked).toEqual([{ key: 'ab'.repeat(32), confirmed: true }]);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('offers revoke-and-rotate only for a native tag 12 target and sends that device key', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    const plain: string[] = [];
    const rotated: string[] = [];
    const base = { cryptoUserId: 'owner-a', kind: 'personal' as const, machineId: null };
    const state = {
      epoch: 1,
      rotationRequired: false,
      updatePending: false,
      mayRotate: true,
      devices: [
        { ...base, key: 'aa'.repeat(32), self: true, mayRevoke: true },
        { ...base, key: 'bb'.repeat(32), self: false, mayRevoke: true, mayRevokeAndRotate: true },
        { ...base, key: 'cc'.repeat(32), self: false, mayRevoke: true },
      ],
    };
    const open = async (key: string) => {
      await act(async () =>
        (
          container.querySelector(
            `[data-testid="e2ee-device-revoke"][data-device-key="${key}"]`
          ) as HTMLButtonElement
        ).click()
      );
      return document.querySelector('[data-testid="e2ee-device-revoke-rotate-action"]');
    };
    try {
      await act(async () =>
        root.render(
          <E2eeDevicesPanel
            state={state}
            onRevoke={(key) => void plain.push(key)}
            onRevokeAndRotate={(key) => void rotated.push(key)}
            onRetry={() => {}}
          />
        )
      );
      expect(await open('cc'.repeat(32))).toBeNull();
      await act(async () =>
        (
          document.querySelector(
            '[data-testid="e2ee-device-revoke-confirm-action"]'
          ) as HTMLButtonElement
        ).click()
      );
      expect(plain).toEqual(['cc'.repeat(32)]);
      const action = (await open('bb'.repeat(32))) as HTMLButtonElement;
      expect(action.textContent).toBe('e2ee.security.revokeAndRotate');
      expect(document.querySelector('[data-testid="e2ee-revoke-rotate-hint"]')?.textContent).toBe(
        'e2ee.security.revokeAndRotateHint'
      );
      await act(async () => action.click());
      expect(rotated).toEqual(['bb'.repeat(32)]);
      expect(plain).toEqual(['cc'.repeat(32)]);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('marks a name read from a workspace note as unverified and never marks local facts', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    const base = { cryptoUserId: 'owner-a', mayRevoke: true, kind: 'personal' as const };
    const noted = { ...base, key: 'bb'.repeat(32), deviceId: 'bb'.repeat(16), self: false };
    const own = { ...base, key: 'aa'.repeat(32), deviceId: 'aa'.repeat(16), self: true };
    try {
      await act(async () =>
        root.render(
          <E2eeDevicesPanel
            state={{
              epoch: 1,
              rotationRequired: false,
              updatePending: false,
              mayRotate: true,
              devices: [own, noted],
            }}
            notes={new Map([[noted.deviceId, { label: 'Forged name' }]])}
            localLabel="Synthetic laptop"
            onRevoke={() => {}}
            onRetry={() => {}}
          />
        )
      );
      const rows = Array.from(container.querySelectorAll('p')).filter((row) =>
        /Forged name|Synthetic laptop/.test(row.textContent ?? '')
      );
      expect(rows.map((row) => row.textContent)).toEqual([
        expect.stringContaining('Synthetic laptop'),
        expect.stringContaining('Forged name'),
      ]);
      expect(rows[0]?.querySelector('[data-testid="e2ee-note-marker"]')).toBeNull();
      expect(rows[1]?.querySelector('[data-testid="e2ee-note-marker"]')).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('fills this device from local facts and machine rows from the machine directory only', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    const base = { cryptoUserId: 'owner-a', mayRevoke: true };
    const self = {
      ...base,
      key: 'aa'.repeat(32),
      kind: 'personal' as const,
      machineId: null,
      self: true,
    };
    const other = {
      ...base,
      key: 'bb'.repeat(32),
      kind: 'personal' as const,
      machineId: null,
      self: false,
    };
    const machine = {
      ...base,
      key: 'cc'.repeat(32),
      kind: 'machine' as const,
      machineId: 'm-1',
      self: false,
    };
    const unknownMachine = { ...machine, key: 'dd'.repeat(32), machineId: 'm-2' };
    try {
      await act(async () =>
        root.render(
          <E2eeDevicesPanel
            state={{
              epoch: 1,
              rotationRequired: false,
              updatePending: false,
              mayRotate: true,
              devices: [self, other, machine, unknownMachine],
            }}
            // The server has not stored any device profile yet.
            directory={{
              workspaceId: 'w',
              profiles: [{ cryptoUserId: 'owner-a', name: 'Alice', image: null }],
            }}
            localLabel="Synthetic laptop · macOS 26.1"
            machines={new Map([['m-1', { name: 'Build box', os: 'linux', cliVersion: '0.104.0' }]])}
            onRevoke={() => {}}
            onRetry={() => {}}
          />
        )
      );
      expect(container.textContent).toContain('Alice · Synthetic laptop');
      expect(container.textContent).toContain('Alice · Build box · Linux');
      // Neither local nor machine facts are borrowed by rows they do not describe.
      expect(container.textContent).toContain('Alice · e2ee.deviceIdentity.personal');
      expect(container.textContent).toContain('Alice · e2ee.deviceIdentity.machine');
      expect(container.textContent?.match(/Synthetic laptop/g)).toHaveLength(1);
      expect(container.textContent?.match(/Build box/g)).toHaveLength(1);
      expect(container.textContent).not.toContain('e2ee.deviceIdentity.detailsUnavailable');
      const otherDetails = container.querySelector(
        `[data-testid="e2ee-device-details"][data-device-key="${other.key}"]`
      ) as HTMLButtonElement;
      await act(async () => otherDetails.click());
      expect(container.textContent).toContain('e2ee.deviceIdentity.detailsUnavailable');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('stops reporting to a server without the profile mutation until the profile changes', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    const reports: unknown[] = [];
    const port = {
      ...TEST_CLOUD_PLATFORM.e2eeWorkspaces!,
      reportDeviceProfile: async (input: unknown) => {
        reports.push(input);
        throw new Error(
          "[CONVEX M(e2eeWorkspaces:reportDeviceProfile)] Could not find public function for 'e2eeWorkspaces:reportDeviceProfile'"
        );
      },
      memberProfiles: async () => ({ workspaceId: 'workspace', profiles: [] }),
    };
    const state = () => ({
      epoch: 1,
      rotationRequired: false,
      updatePending: false,
      mayRotate: true,
      devices: [
        {
          key: 'aa'.repeat(32),
          kind: 'personal' as const,
          machineId: null,
          self: true,
          mayRevoke: true,
        },
      ],
    });
    function Fixture({ value }: { value: ReturnType<typeof state> }) {
      useDeviceDirectory(
        port,
        { status: 'authenticated', user: { id: 'a', name: 'a', email: '' } },
        'workspace',
        'a',
        value
      );
      return null;
    }
    try {
      await act(async () => root.render(<Fixture value={state()} />));
      // Each verified management refresh yields a new state object.
      await act(async () => root.render(<Fixture value={state()} />));
      await act(async () => root.render(<Fixture value={state()} />));
      expect(reports).toHaveLength(1);
      window.__LODY_APP_INFO__ = { model: 'iPhone18,1', os_name: 'ios', os_version: '26.0' };
      (window as Window & { __LODY_NATIVE__?: boolean }).__LODY_NATIVE__ = true;
      await act(async () => window.dispatchEvent(new Event('lody:app-info-updated')));
      expect(reports).toHaveLength(2);
      expect(reports.at(-1)).toMatchObject({
        profile: { client: 'mobile', model: 'iPhone 17 Pro' },
      });
    } finally {
      await act(async () => root.unmount());
      delete window.__LODY_APP_INFO__;
      delete (window as Window & { __LODY_NATIVE__?: boolean }).__LODY_NATIVE__;
    }
  });

  it('reports only this device, refreshes legacy metadata and discards another account’s late directory', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    const reports: unknown[] = [];
    let resolveOld!: (value: any) => void;
    let old = true;
    const port = {
      ...TEST_CLOUD_PLATFORM.e2eeWorkspaces!,
      reportDeviceProfile: async (input: unknown) => {
        reports.push(input);
        return null;
      },
      memberProfiles: async () =>
        old
          ? new Promise<any>((resolve) => {
              resolveOld = resolve;
            })
          : { workspaceId: 'workspace', profiles: [], devices: [] },
    };
    const state = {
      epoch: 1,
      rotationRequired: false,
      updatePending: false,
      mayRotate: true,
      devices: [
        {
          key: 'aa'.repeat(32),
          kind: 'personal' as const,
          machineId: null,
          self: true,
          mayRevoke: true,
        },
        {
          key: 'bb'.repeat(32),
          kind: 'personal' as const,
          machineId: null,
          self: false,
          mayRevoke: true,
        },
      ],
    };
    function Fixture({ account }: { account: string }) {
      const directory = useDeviceDirectory(
        port,
        { status: 'authenticated', user: { id: account, name: account, email: '' } },
        'workspace',
        account,
        state
      );
      return <p>{directory?.profiles.map((p) => p.name).join(',') ?? 'no labels'}</p>;
    }
    try {
      await act(async () => root.render(<Fixture account="a" />));
      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({
        signingPublicKey: state.devices[0]!.key,
        profile: { client: 'web' },
      });
      old = false;
      await act(async () => root.render(<Fixture account="b" />));
      await act(async () =>
        resolveOld({
          workspaceId: 'workspace',
          profiles: [{ cryptoUserId: 'x', name: 'Old account', image: null }],
        })
      );
      expect(container.textContent).not.toContain('Old account');
      // The native shell can finish collecting OS/model information after mount.
      window.__LODY_APP_INFO__ = { model: 'iPhone18,1', os_name: 'ios', os_version: '26.0' };
      (window as Window & { __LODY_NATIVE__?: boolean }).__LODY_NATIVE__ = true;
      await act(async () => window.dispatchEvent(new Event('lody:app-info-updated')));
      expect(reports.at(-1)).toMatchObject({
        signingPublicKey: state.devices[0]!.key,
        profile: { client: 'mobile', model: 'iPhone 17 Pro', osVersion: '26.0' },
      });
    } finally {
      await act(async () => root.unmount());
      delete window.__LODY_APP_INFO__;
      delete (window as Window & { __LODY_NATIVE__?: boolean }).__LODY_NATIVE__;
      vi.unstubAllGlobals();
    }
  });

  it('does not claim an iPhone model or real OS version from a browser compatibility UA', () => {
    const original = Object.getOwnPropertyDescriptor(navigator, 'userAgent');
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X)',
    });
    try {
      expect(collectE2eeDeviceProfile()).toMatchObject({ client: 'web' });
      expect(collectE2eeDeviceProfile().model).toBeUndefined();
      expect(collectE2eeDeviceProfile().osVersion).toBeUndefined();
    } finally {
      if (original) Object.defineProperty(navigator, 'userAgent', original);
      else delete (navigator as unknown as Record<string, unknown>).userAgent;
    }
  });
});

it('keeps the newer device profile when the initial directory read finishes after the post-update read', async () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  type Directory = import('@lody/cloud-api').E2eeWorkspaceMemberProfiles;
  const replies: ((value: Directory) => void)[] = [];
  const port = {
    ...TEST_CLOUD_PLATFORM.e2eeWorkspaces!,
    reportDeviceProfile: async () => null,
    memberProfiles: () => new Promise<Directory>((resolve) => replies.push(resolve)),
  };
  const state = {
    epoch: 1,
    rotationRequired: false,
    updatePending: false,
    mayRotate: true,
    devices: [
      {
        key: 'aa'.repeat(32),
        kind: 'personal' as const,
        machineId: null,
        self: true,
        mayRevoke: true,
      },
    ],
  };
  function Fixture() {
    const directory = useDeviceDirectory(
      port,
      { status: 'authenticated', user: { id: 'a', name: 'a', email: '' } },
      'workspace',
      'a',
      state
    );
    return <p>{directory?.devices?.[0]?.profile.osVersion ?? 'loading'}</p>;
  }
  try {
    await act(async () => root.render(<Fixture />));
    const value = (version: string): Directory => ({
      workspaceId: 'workspace',
      profiles: [],
      devices: [
        {
          signingPublicKey: state.devices[0]!.key,
          profile: { client: 'mobile', osVersion: version },
        },
      ],
    });
    await act(async () => replies[1]!(value('26.1')));
    await act(async () => replies[0]!(value('26.0')));
    expect(container.textContent).toBe('26.1');
  } finally {
    await act(async () => root.unmount());
  }
});
