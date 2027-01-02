// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { E2eeRecoverySetup } from '../src/components/e2ee-recovery-setup';
import { onWorkspaceRecoveryChanged } from '../src/components/settings/e2ee/recovery-changes';
import { readRecoveryFileChecked } from '../src/components/settings/e2ee/recovery-file-checked';
import {
  E2eeRecoveryHostContext,
  type RecoveryPort,
  type RecoveryUnlockMethod,
} from '../src/components/settings/e2ee/recovery-port';
import { ForceDesktopLayoutProvider, ForceMobileLayoutProvider } from '../src/hooks/use-mobile';
import { syntheticRecoveryPort } from '../src/stories/synthetic-recovery-port';
import { createTestI18n, withTestI18n } from './test-i18n';

const WORKSPACE = 'acme';
const SECRET = 'correct horse battery';

/** One account's recovery, as a host keeps it. */
const host = {
  passkey: true,
  /** Whether the host knows the new workspace yet. */
  listed: true,
  replacing: false,
  vault: null as RecoveryUnlockMethod | null,
  created: 0,
  /** The vault opens, but the host cannot back the workspace up. */
  failing: false,
  backedUp: false,
  /** Every system prompt that opened. */
  prompts: [] as string[],
  /** What the person does with the next ones; without an entry they confirm. */
  answers: [] as ('confirm' | 'dismiss' | Promise<'confirm'>)[],
};
const confirms = async (prompt: string) => {
  host.prompts.push(prompt);
  return (await (host.answers.shift() ?? 'confirm')) === 'confirm';
};
const createVault = (method: RecoveryUnlockMethod) => {
  if (host.vault) throw new Error('e2ee_recovery_exists');
  host.vault = method;
  host.created += 1;
  return { outcome: 'created', vaultId: `vault-${host.created}` } as const;
};
const backUp = () => {
  host.backedUp = !host.failing;
  return { outcome: host.failing ? 'Failed' : 'Committed', recoverable: host.backedUp };
};
const cancelled = { outcome: 'cancelled' } as const;
const port: RecoveryPort = syntheticRecoveryPort({
  plan: async () => ({
    hasVault: host.vault !== null,
    replacing: host.replacing,
    ...(host.vault && {
      methods: {
        hasFile: host.vault === 'file',
        hasPassword: host.vault === 'password',
        hasPasskey: host.vault === 'passkey',
      },
    }),
    covered: host.listed
      ? [
          {
            id: WORKSPACE,
            name: 'Acme',
            status: host.backedUp ? { kind: 'verified', update: 1 } : { kind: 'notSet' },
          },
        ]
      : [],
    uncovered: [],
  }),
  passkeyAvailable: async () => host.passkey,
  create: async () => ((await confirms('save the file')) ? createVault('file') : cancelled),
  createWithPassword: async () => createVault('password'),
  createWithPasskey: async () => {
    // A real host writes the vault only after both prompts.
    if (!(await confirms('save the passkey')) || !(await confirms('test the passkey')))
      return cancelled;
    return { ...createVault('passkey'), backup: backUp() };
  },
  setupWorkspace: async (_id, method, options) => {
    if (method === 'password') {
      if (options?.password !== SECRET) throw new Error('e2ee_recovery_authentication');
    } else if (!(await confirms(`open the ${method}`))) return cancelled;
    return backUp();
  },
});

let root: Root;
let container: HTMLDivElement;
let left: string[];
const i18n = createTestI18n({ keyLabels: true });

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers();
  localStorage.clear();
  Object.assign(host, {
    passkey: true,
    listed: true,
    replacing: false,
    vault: null,
    created: 0,
    failing: false,
    backedUp: false,
    prompts: [],
    answers: [],
  });
  left = [];
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const Computer = ForceDesktopLayoutProvider;
const Phone = ({ children }: { children: ReactNode }) => (
  <ForceMobileLayoutProvider force>{children}</ForceMobileLayoutProvider>
);
const show = (recovery: { port: RecoveryPort } | null = { port }, Device = Computer) =>
  act(async () =>
    root.render(
      withTestI18n(
        <Provider store={createStore()}>
          <E2eeRecoveryHostContext.Provider value={recovery}>
            <Device>
              <E2eeRecoverySetup
                workspaceId={WORKSPACE}
                workspaceName="Acme"
                accountId="lin"
                onDone={() => left.push('done')}
                onSkip={() => left.push('skipped')}
              />
            </Device>
          </E2eeRecoveryHostContext.Provider>
        </Provider>,
        i18n
      )
    )
  );
const control = <T extends HTMLElement = HTMLButtonElement>(id: string) =>
  container.querySelector<T>(`[data-testid="e2ee-recovery-setup-${id}"]`);
const press = (id: 'continue' | 'skip') => act(async () => control(id)!.click());
const choose = (label: string) =>
  act(async () =>
    [...container.querySelectorAll('button')]
      .find((button) => button.textContent === label)!
      .click()
  );
const type = (id: string, value: string) =>
  act(async () => {
    const field = control<HTMLInputElement>(id)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
const wait = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));

it('asks again only on a press after a passkey prompt was closed', async () => {
  const both = ['save the passkey', 'test the passkey'];
  host.answers = ['confirm', 'dismiss'];
  await show();
  expect(control('continue')!.textContent).toBe('e2ee.recoverySetup.passkey.withPasskey');
  expect(container.textContent).toContain('e2ee.recoverySetup.replace.firstPrompt');
  expect(container.textContent).toContain('e2ee.recoverySetup.replace.secondPrompt');
  // Where it is kept decides whether it helps once this device is lost.
  expect(container.textContent).toContain('e2ee.recoverySetup.passkey.saveIn.other');
  await press('continue');
  expect(container.querySelector('h1')!.textContent).toBe('e2ee.recoverySetup.unfinished.title');
  expect(container.textContent).toContain('e2ee.recoverySetup.unfinished.passkey');
  expect(control('continue')!.textContent).toBe('e2ee.recoverySetup.passkey.retry');
  expect(container.querySelector('[role="alert"]')).toBeNull();
  await wait(60_000);
  expect(host.prompts).toEqual(both);
  expect(left).toEqual([]);

  await press('continue');
  expect(host.prompts).toEqual([...both, ...both]);
  expect(left).toEqual(['done']);
});

it('does not blame a prompt when the backup failed, and retries it with the passkey it saved', async () => {
  const told = (key: string) => container.textContent!.includes(`e2ee.${key}`);
  host.failing = true;
  await show();
  await press('continue');
  expect(told('recovery.failed')).toBe(true);
  expect(told('recoverySetup.unfinished.passkey')).toBe(false);
  await press('continue');
  expect(told('recovery.failed')).toBe(true);

  // Both confirmations are done: closing the retry's prompt leaves only the workspace out.
  host.failing = false;
  host.answers = ['dismiss'];
  await press('continue');
  expect(told('recoverySetup.unfinished.add')).toBe(true);
  expect(left).toEqual([]);

  await press('continue');
  expect(host.prompts.at(-1)).toBe('open the passkey');
  expect(host.created).toBe(1);
  expect(host.backedUp).toBe(true);
  expect(left).toEqual(['done']);
});

it('counts a recovery file only once it was opened again', async () => {
  host.passkey = false;
  await show();
  await choose('e2ee.recoverySetup.instead.saveFile');
  expect(container.textContent).toContain('e2ee.recoverySetup.file.open');
  await press('continue');
  // The page changed under the button, so the new title has the focus and is read out.
  expect(document.activeElement?.closest('h1')).toBe(container.querySelector('h1'));
  expect(container.querySelector('h1')!.textContent).toBe('e2ee.recoverySetup.file.testTitle');
  expect(container.textContent).not.toContain('e2ee.recoverySetup.file.open');
  expect(host.prompts).toEqual(['save the file']);
  // Whoever leaves now has a saved file, and Settings must not call it verified.
  expect(readRecoveryFileChecked('lin')).toBeNull();
  expect(left).toEqual([]);
  await press('continue');
  expect(host.prompts).toEqual(['save the file', 'open the file']);
  expect(readRecoveryFileChecked('lin')).not.toBeNull();
  expect(left).toEqual(['done']);
});

it('saves a password only when it was typed the same twice, then tests it', async () => {
  host.passkey = false;
  await show();
  await type('password', SECRET);
  await type('password-again', 'correct horse');
  await press('continue');
  expect(host.created).toBe(0);
  expect(container.querySelector('[role="alert"]')!.textContent).toBe(
    'e2ee.recovery.passwordMismatch'
  );
  await type('password-again', SECRET);
  await press('continue');
  expect(host.backedUp).toBe(true);
  expect(left).toEqual(['done']);
});

it('adds the workspace to the recovery the account already has', async () => {
  host.vault = 'password';
  await show();
  await type('password', 'not the right one');
  await press('continue');
  expect(container.querySelector('[role="alert"]')!.textContent).toBe('e2ee.away.typed.wrong');
  await type('password', SECRET);
  expect(container.querySelector('[role="alert"]')).toBeNull();
  await press('continue');
  expect(host.created).toBe(0);
  expect(host.backedUp).toBe(true);
  expect(left).toEqual(['done']);
});

it('says that the password was wrong when only the retry got an answer', async () => {
  host.vault = 'password';
  let online = false;
  const setupWorkspace: RecoveryPort['setupWorkspace'] = async (...args) => {
    if (!online) throw new Error('fetch failed');
    return port.setupWorkspace(...args);
  };
  await show({ port: { ...port, setupWorkspace } });
  await type('password', 'not the right one');
  await press('continue');
  expect(control('password')).toBeNull();
  online = true;
  await press('continue');
  expect(container.querySelector('[role="alert"]')!.textContent).toBe('e2ee.away.typed.wrong');
  await type('password', SECRET);
  expect(container.querySelector('[role="alert"]')).toBeNull();
  await press('continue');
  expect(left).toEqual(['done']);
});

it('moves the focus to the password step on a phone, without opening its keyboard', async () => {
  await show({ port: { ...port, create: null } }, Phone);
  await choose('e2ee.recoverySetup.instead.password');
  expect(container.querySelector('h1')!.contains(document.activeElement)).toBe(true);
});

it('leaves no typed password in the page when the step fades out', async () => {
  const animate = vi.fn(() => ({}));
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  Object.assign(Element.prototype, { animate });
  try {
    host.passkey = false;
    await show();
    await type('password', SECRET);
    await choose('e2ee.recoverySetup.instead.saveFile');
    const fading = [...container.querySelectorAll('input')];
    expect(fading.length).toBeGreaterThan(0);
    expect(fading.map((field) => field.value).join('')).toBe('');
    expect(container.innerHTML).not.toContain(SECRET);
  } finally {
    Reflect.deleteProperty(Element.prototype, 'animate');
  }
});

it('waits until the host knows the new workspace, and can be put off meanwhile', async () => {
  host.listed = false;
  await show();
  await wait(4_000);
  expect(container.querySelector('[role="status"]')).not.toBeNull();
  expect(control('continue')).toBeNull();
  host.listed = true;
  await wait(2_000);
  expect(control('continue')).not.toBeNull();

  host.listed = false;
  await act(async () => root.unmount());
  root = createRoot(container);
  await show();
  await wait(500);
  await press('skip');
  expect(left).toEqual(['skipped']);
});

it('finishes in the background after Not now, without moving the person', async () => {
  const confirmed = Promise.withResolvers<'confirm'>();
  const changed: unknown[] = [];
  const stop = onWorkspaceRecoveryChanged((account) => changed.push(account));
  host.answers = [confirmed.promise];
  await show();
  await press('continue');
  await press('skip');
  expect(left).toEqual(['skipped']);
  await act(async () => root.unmount());
  root = createRoot(container);
  await act(async () => confirmed.resolve('confirm'));
  stop();
  expect(host.backedUp).toBe(true);
  expect(changed).toEqual(['lin']);
  expect(left).toEqual(['skipped']);
});

it('leaves at once where it has nothing to offer', async () => {
  await show(null);
  expect(left).toEqual(['skipped']);

  // Recovery can also be turned off while the step is open.
  await act(async () => root.unmount());
  root = createRoot(container);
  left = [];
  await show();
  expect(left).toEqual([]);
  await show(null);
  expect(left).toEqual(['skipped']);

  const without = async (recovery: Partial<RecoveryPort>) => {
    await act(async () => root.unmount());
    root = createRoot(container);
    left = [];
    await show({ port: { ...port, ...recovery } });
    expect(left).toEqual(['skipped']);
  };
  await without({
    plan: async () => {
      throw new Error('e2ee_recovery_disabled');
    },
  });
  await without({ create: null, createWithPasskey: null, createWithPassword: null });
  // Only Settings can go on from here, and they need the workspace open.
  host.vault = 'file';
  host.replacing = true;
  await without({});
  host.vault = 'passkey';
  host.replacing = false;
  await without({ passkeyAvailable: async () => false });
});
