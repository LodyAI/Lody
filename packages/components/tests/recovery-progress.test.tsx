// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import { expect, it } from 'vitest';
import { setXWingHpkeWasmEnabled } from '@lody/e2ee-core/internal';
import { preferredRecoveryUnlock } from '../src/components/settings/e2ee/preferred-recovery-unlock';
import { RecoveryVaultSection } from '../src/components/settings/e2ee/recovery-vault-section';
import {
  E2eeRecoveryHostContext,
  type RecoveryPort,
  type RecoveryRestoreResult,
} from '../src/components/settings/e2ee/recovery-port';
import { e2eeRecoveryVaultEnabledAtom } from '../src/atoms/settings';
import { TestCloudPlatformProvider } from './test-platform';
import { createTestI18n, withTestI18n } from './test-i18n';

it('shows each installed workspace while its peer is waiting and ignores results after account change', async () => {
  const store = createStore();
  store.set(e2eeRecoveryVaultEnabledAtom, true);
  let observedSignal: AbortSignal | undefined;
  let observe: ((row: RecoveryRestoreResult) => void) | undefined;
  const done = Promise.withResolvers<Awaited<ReturnType<RecoveryPort['restore']>>>();
  const never = () => new Promise<never>(() => {});
  const port: RecoveryPort = {
    plan: async () => ({
      hasVault: true,
      replacing: false,
      methods: { hasFile: true, hasPassword: false, hasPasskey: false },
      covered: [],
      uncovered: [
        { id: 'first', name: 'Same name' },
        { id: 'second', name: 'Same name' },
      ],
    }),
    securityEvents: async () => [],
    passkeyAvailable: async () => false,
    create: null,
    checkFile: null,
    replacement: null,
    setupWorkspace: never,
    setupWorkspaces: never,
    passkeyDefaultLabel: never,
    addPasskey: never,
    listPasskeys: never,
    removePasskey: never,
    restore: (_method, _options, onResult, signal) => {
      observedSignal = signal;
      observe = onResult;
      return done.promise;
    },
  };
  const host = { port };
  const i18n = createTestI18n({ keyLabels: true });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const render = (accountId: string) =>
    root.render(
      withTestI18n(
        <TestCloudPlatformProvider>
          <Provider store={store}>
            <E2eeRecoveryHostContext.Provider value={host}>
              <RecoveryVaultSection accountId={accountId} />
            </E2eeRecoveryHostContext.Provider>
          </Provider>
        </TestCloudPlatformProvider>,
        i18n
      )
    );
  try {
    await act(async () => render('account-a'));
    const button = [...container.querySelectorAll('button')].find(
      (el) => el.textContent === 'e2ee.recovery.restore'
    );
    expect(button).toBeDefined();
    await act(async () => button!.click());
    expect(
      container
        .querySelector('[data-recovery-result="second"]')
        ?.getAttribute('data-recovery-outcome')
    ).toBe('Restoring');
    await act(async () =>
      observe!({ workspaceId: 'first', name: 'Same name', outcome: 'Committed' })
    );
    const status = (id: string) =>
      container.querySelector(`[data-recovery-result="${id}"] [data-recovery-status]`)?.textContent;
    expect(status('first')).toBe('e2ee.recovery.restoreStatus.restored');
    expect(status('second')).toBe('e2ee.recovery.restoreStatus.restoring');
    await act(async () => render('account-b'));
    expect(observedSignal?.aborted).toBe(true);
    await act(async () => {
      observe!({
        workspaceId: 'second',
        name: 'Same name',
        outcome: 'Committed',
        partialEpochKey: true,
      });
      done.resolve({
        outcome: 'restored',
        results: [{ workspaceId: 'second', name: 'Same name', outcome: 'Committed' }],
      });
    });
    expect(container.querySelector('[data-recovery-result]')).toBeNull();
  } finally {
    done.resolve({ outcome: 'cancelled' });
    await act(async () => root.unmount());
    container.remove();
  }
});

it('desktop progress detaches without cancelling recovery and keeps partial-key results', async () => {
  const { desktopRecoveryPort } =
    await import('../src/components/settings/e2ee/recovery-desktop-port');
  const previous = window.ipc;
  const listeners = new Set<(payload: unknown) => void>();
  const done = Promise.withResolvers<{ outcome: 'restored'; results: RecoveryRestoreResult[] }>();
  let operationId: string | undefined;
  const e2ee = {
    restoreFromRecoveryFile: (_method: string, _options: unknown, id: string) => {
      operationId = id;
      return done.promise;
    },
  } as unknown as Parameters<typeof desktopRecoveryPort>[0];
  window.ipc = {
    invoke: async () => undefined,
    on: (_channel, listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    send: () => {},
  };
  const received: RecoveryRestoreResult[] = [];
  const observation = new AbortController();
  try {
    const restoring = desktopRecoveryPort(e2ee).restore(
      'file',
      undefined,
      (row) => received.push(row),
      observation.signal
    );
    const row = {
      workspaceId: 'first',
      name: 'First',
      outcome: 'Committed',
      partialEpochKey: true,
    };
    for (const listener of listeners) listener({ operationId: 'other-window', result: row });
    expect(received).toEqual([]);
    for (const listener of listeners) listener({ operationId, result: row });
    expect(received).toEqual([row]);
    observation.abort();
    expect(listeners.size).toBe(0);
    done.resolve({ outcome: 'restored', results: [row] });
    expect(await restoring).toEqual({ outcome: 'restored', results: [row] });
  } finally {
    done.resolve({ outcome: 'restored', results: [] });
    window.ipc = previous;
  }
});

it('prefers known vault unlock methods before an unknown passkey', () => {
  expect(preferredRecoveryUnlock(undefined, true)).toBeUndefined();
  const passwordOnly = { hasFile: false, hasPassword: true, hasPasskey: null };
  expect(preferredRecoveryUnlock(passwordOnly, true)).toBe('password');
  expect(preferredRecoveryUnlock({ ...passwordOnly, hasFile: true }, true)).toBe('file');
  expect(preferredRecoveryUnlock({ ...passwordOnly, hasPasskey: true }, true)).toBe('passkey');
  expect(preferredRecoveryUnlock({ ...passwordOnly, hasPasskey: true }, false)).toBe('password');
  expect(
    preferredRecoveryUnlock({ hasFile: false, hasPassword: false, hasPasskey: true }, false)
  ).toBeUndefined();
});

it('forwards blocking workspace and step from desktop replacement Pending outcomes', async () => {
  const { desktopRecoveryPort } =
    await import('../src/components/settings/e2ee/recovery-desktop-port');
  const e2ee = {
    continueRecoveryReplacement: async () => ({
      outcome: 'Pending' as const,
      step: 'setup' as const,
      workspace: 'Design Team',
    }),
    abandonRecoveryReplacement: async () => ({
      outcome: 'Pending' as const,
      step: 'revoke' as const,
      workspace: 'Ops Vault',
    }),
  } as unknown as Parameters<typeof desktopRecoveryPort>[0];
  const port = desktopRecoveryPort(e2ee);
  expect(await port.replacement!.finish({ compromised: false })).toEqual({
    outcome: 'Pending',
    step: 'setup',
    workspace: 'Design Team',
  });
  expect(await port.replacement!.abandon()).toEqual({
    outcome: 'Pending',
    step: 'revoke',
    workspace: 'Ops Vault',
  });
});

it('desktop passkey creation hands main This workspace and returns its backup in the same call', async () => {
  const { desktopRecoveryPort } =
    await import('../src/components/settings/e2ee/recovery-desktop-port');
  const requests: unknown[] = [];
  let results = [{ workspaceId: 'here', outcome: 'Committed', recoverable: true }];
  const e2ee = {
    createRecoveryVault: async (input: unknown) => {
      requests.push(input);
      return { outcome: 'created', vaultId: 'vault', backup: { outcome: 'settled', results } };
    },
  } as unknown as Parameters<typeof desktopRecoveryPort>[0];
  const port = desktopRecoveryPort(e2ee);
  expect(await port.createWithPasskey!('Work Mac', 'here')).toEqual({
    outcome: 'created',
    vaultId: 'vault',
    backup: { outcome: 'Committed', recoverable: true },
  });
  expect(requests).toEqual([{ method: 'passkey', label: 'Work Mac', backupWorkspaceId: 'here' }]);
  // Main could not reach This workspace: the vault exists and the backup is still to do.
  results = [];
  expect(await port.createWithPasskey!('Work Mac', 'here')).toEqual({
    outcome: 'created',
    vaultId: 'vault',
    backup: { outcome: 'Failed', recoverable: false },
  });
});

it('identifies the blocking workspace when vault replacement returns Pending and falls back when omitted', async () => {
  const store = createStore();
  store.set(e2eeRecoveryVaultEnabledAtom, true);
  let nextFinishResult:
    | { outcome: 'Pending'; step?: 'setup' | 'revoke'; workspace?: string }
    | { outcome: 'Committed' } = {
    outcome: 'Pending',
    step: 'setup',
    workspace: 'ws-2',
  };
  const never = () => new Promise<never>(() => {});
  const port: RecoveryPort = {
    plan: async () => ({
      hasVault: true,
      replacing: true,
      methods: { hasFile: true, hasPassword: false, hasPasskey: false },
      covered: [
        { id: 'ws-1', name: 'Alpha', status: { kind: 'verified', update: 1 } },
        { id: 'ws-2', name: 'Beta Vault', status: { kind: 'saved' } },
      ],
      uncovered: [],
    }),
    securityEvents: async () => [],
    passkeyAvailable: async () => false,
    create: null,
    checkFile: null,
    replacement: {
      begin: async () => ({ outcome: 'begun' }),
      finish: async () => nextFinishResult,
      replace: async () => nextFinishResult,
      continue: async () => nextFinishResult,
      abandon: async () => ({ outcome: 'Committed' }),
    },
    setupWorkspace: never,
    setupWorkspaces: never,
    passkeyDefaultLabel: never,
    addPasskey: never,
    listPasskeys: never,
    removePasskey: never,
    restore: never,
    securityEvents: async () => [],
    passkeyAvailable: async () => false,
  } as unknown as RecoveryPort;
  const host = { port };
  const i18n = createTestI18n({ keyLabels: true, exposeValues: true });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        withTestI18n(
          <TestCloudPlatformProvider>
            <Provider store={store}>
              <E2eeRecoveryHostContext.Provider value={host}>
                <RecoveryVaultSection accountId="account-a" />
              </E2eeRecoveryHostContext.Provider>
            </Provider>
          </TestCloudPlatformProvider>,
          i18n
        )
      )
    );
    const continueBtn = [...container.querySelectorAll('button')].find(
      (el) => el.textContent === 'e2ee.recovery.replaceContinue'
    );
    expect(continueBtn).toBeDefined();
    await act(async () => continueBtn!.click());
    const finishBtn = [...document.body.querySelectorAll('button')].find(
      (el) => el.textContent === 'e2ee.recovery.replaceFinish'
    );
    expect(finishBtn).toBeDefined();
    await act(async () => finishBtn!.click());
    expect(container.textContent).toContain(
      'e2ee.recovery.replacePendingWorkspace {"workspace":"Beta Vault"}'
    );

    // When no workspace is returned, fall back smoothly to the generic pending notice.
    nextFinishResult = { outcome: 'Pending' };
    const continueBtn2 = [...container.querySelectorAll('button')].find(
      (el) => el.textContent === 'e2ee.recovery.replaceContinue'
    );
    await act(async () => continueBtn2!.click());
    const finishBtn2 = [...document.body.querySelectorAll('button')].find(
      (el) => el.textContent === 'e2ee.recovery.replaceFinish'
    );
    await act(async () => finishBtn2!.click());
    expect(container.textContent).toContain('e2ee.recovery.replacePending');
    expect(container.textContent).not.toContain('e2ee.recovery.replacePendingWorkspace');
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it.each([
  [{ outcome: 'Committed' as const }, 'e2ee.recovery.replaceAbandoned'],
  [
    { outcome: 'Committed' as const, unconfirmed: true as const },
    'e2ee.recovery.replaceAbandonedUnconfirmed',
  ],
])('says whether an abandoned replacement was cut off: %j', async (abandoned, notice) => {
  const { desktopRecoveryPort } =
    await import('../src/components/settings/e2ee/recovery-desktop-port');
  const abandon = desktopRecoveryPort({
    abandonRecoveryReplacement: async () => abandoned,
  } as unknown as Parameters<typeof desktopRecoveryPort>[0]).replacement!.abandon;
  const store = createStore();
  store.set(e2eeRecoveryVaultEnabledAtom, true);
  const port = {
    plan: async () => ({
      hasVault: true,
      replacing: true,
      methods: { hasFile: true, hasPassword: false, hasPasskey: false },
      covered: [{ id: 'ws-1', name: 'Alpha', status: { kind: 'verified', update: 1 } }],
      uncovered: [],
    }),
    securityEvents: async () => [],
    passkeyAvailable: async () => false,
    create: null,
    checkFile: null,
    replacement: { abandon },
  } as unknown as RecoveryPort;
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        withTestI18n(
          <TestCloudPlatformProvider>
            <Provider store={store}>
              <E2eeRecoveryHostContext.Provider value={{ port }}>
                <RecoveryVaultSection accountId="account-a" />
              </E2eeRecoveryHostContext.Provider>
            </Provider>
          </TestCloudPlatformProvider>,
          createTestI18n({ keyLabels: true })
        )
      )
    );
    const button = [...container.querySelectorAll('button')].find(
      (el) => el.textContent === 'e2ee.recovery.replaceAbandon'
    );
    await act(async () => button!.click());
    expect(
      [...container.querySelectorAll('*')].some(
        (el) => el.childElementCount === 0 && el.textContent === notice
      )
    ).toBe(true);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it('shows WebAssembly guidance card in recovery vault when WebAssembly is unavailable', async () => {
  const store = createStore();
  store.set(e2eeRecoveryVaultEnabledAtom, true);
  const never = () => new Promise<never>(() => {});
  const port: RecoveryPort = {
    plan: async () => ({
      exists: false,
      setupTargets: [],
      restoreTargets: [],
      workspaces: [],
      capabilities: {
        file: true,
        password: true,
        passkey: false,
        setup: true,
        restore: true,
      },
    }),
    createWithFile: never,
    createWithPassword: never,
    createWithPasskey: never,
    openWithFile: never,
    openWithPassword: never,
    openWithPasskey: never,
    addPassword: never,
    removePassword: never,
    setupWorkspace: never,
    setupWorkspaces: never,
    passkeyDefaultLabel: never,
    addPasskey: never,
    listPasskeys: never,
    removePasskey: never,
    restore: never,
    securityEvents: async () => [],
    passkeyAvailable: async () => false,
  } as unknown as RecoveryPort;
  const i18n = createTestI18n({ keyLabels: true });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  setXWingHpkeWasmEnabled(false);
  try {
    await act(async () =>
      root.render(
        withTestI18n(
          <TestCloudPlatformProvider>
            <Provider store={store}>
              <E2eeRecoveryHostContext.Provider value={{ port }}>
                <RecoveryVaultSection accountId="account-a" />
              </E2eeRecoveryHostContext.Provider>
            </Provider>
          </TestCloudPlatformProvider>,
          i18n
        )
      )
    );
    const card = container.querySelector('[data-testid="e2ee-wasm-unavailable-card"]');
    expect(card).not.toBeNull();
    expect(card!.textContent).toContain('e2ee.failure.wasmUnavailable.title');
    expect(card!.textContent).toContain('e2ee.failure.wasmUnavailable.body');
  } finally {
    setXWingHpkeWasmEnabled(true);
    await act(async () => root.unmount());
    container.remove();
  }
});
