// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from '@tanstack/react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createLocalPlatformProvider,
  createStaticStore,
  type E2eeManagementState,
} from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';
import type { ElectronCliState } from '@lody/shared';
import {
  currentWorkspaceSlugAtom,
  settingsActiveTabAtom,
  settingsDialogOpenAtom,
  settingsEncryptionSectionAtom,
} from '../src/atoms';
import { localAgentEnabledAtom, localProbeEffectAtom } from '../src/atoms/local-probe';
import { runtimeAtom } from '../src/atoms/runtime';
import { E2eeHomeNotices } from '../src/components/e2ee-home-notices';
import { E2eeJoinRequests } from '../src/components/e2ee-join-requests';
import {
  E2eeDeviceRequestsContext,
  type E2eeDeviceRequestsUi,
} from '../src/components/pages/e2ee-device-requests';
import {
  E2eeRecoveryHostContext,
  type RecoveryPort,
} from '../src/components/settings/e2ee/recovery-port';
import { ForceDesktopLayoutProvider, ForceMobileLayoutProvider } from '../src/hooks/use-mobile';
import { recordE2eeArrival, readE2eeSetup } from '../src/lib/e2ee-setup-state';
import { joiningDeviceId } from '../src/lib/e2ee-joining-device';
import { getDownloadPageUrl } from '../src/lib/lody-urls';
import { notifyE2eeLedgerChanged } from '../src/providers/e2ee-runtime-notifications';
import { keyPackage } from './fixtures/member-key-package';
import { createTestI18n, withTestI18n } from './test-i18n';

const moving = vi.hoisted(() => ({ into: null as string | null }));
vi.mock('../src/providers/local-platform-provider', async (original) => ({
  ...(await original<object>()),
  useLocalWorkspaceListing: () => [{ move: { targetWorkspaceId: moving.into } }],
}));

const ACCOUNT = 'lin';
const WORKSPACE = 'acme';
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 1);

type Device = E2eeManagementState['devices'][number];
const device = (byte: string, extra: Partial<Device> = {}): Device => ({
  key: byte.repeat(32),
  deviceId: byte.repeat(32),
  kind: 'personal',
  machineId: null,
  self: false,
  mayRevoke: true,
  cryptoUserId: ACCOUNT,
  ...extra,
});
const self = device('1a', { self: true });
const laptop = device('2b');
const chensMac = device('3c', {
  cryptoUserId: 'chen',
  deviceId: joiningDeviceId(keyPackage.keyPackageHex)!,
});
const recoveryDevice = device('9f', { kind: 'recovery' });
const request = {
  workspaceId: WORKSPACE,
  requestId: '55'.repeat(16),
  ...keyPackage,
  applicantName: 'Chen',
  applicantEmail: 'chen@example.com',
};

/** What the hosts answer. Everything the card says has to come from here. */
const host = {
  devices: [self],
  /** `elsewhere`: the account has a backup, but this device's own records do not mention this
   * workspace. `unfinished`: they do, and the backup was never tested. */
  recovery: 'missing' as 'missing' | 'ready' | 'elsewhere' | 'unfinished',
  role: 'owner' as 'owner' | 'admin' | 'member',
  joining: [] as object[],
  cli: null as ElectronCliState | null,
  /** Called before each answer: may hold it back, or fail it. */
  before: async (_answer: 'ledger' | 'recovery' | 'joining' | 'access'): Promise<void> => {},
};
let visits = 0;
const cliState = (phase: ElectronCliState['phase'], runs: boolean) =>
  ({
    phase,
    localAgentEnabled: true,
    runtime: { connectedWorkspaces: runs ? [{ id: WORKSPACE }] : [] },
  }) as unknown as ElectronCliState;

let cliChanged: (state: ElectronCliState) => void;
let requests: E2eeDeviceRequestsUi;
let pressed: string[];
let store: ReturnType<typeof createStore>;
let stopLocalProbe = () => {};
let root: Root;
let container: HTMLDivElement;
const i18n = createTestI18n({ keyLabels: true });
const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory() });

const onDesktop = () => {
  vi.stubGlobal('__LODY_ELECTRON__', true);
  vi.stubGlobal('__LODY_PLATFORM__', { os: 'darwin', homeDir: '/Users/lin' });
  vi.stubGlobal('ipc', {
    invoke: async (channel: string) => (channel === 'cli.getState' ? host.cli : undefined),
    on: (channel: string, listener: typeof cliChanged) => {
      if (channel === 'cli.state') cliChanged = listener;
      return () => {};
    },
    send: () => {},
  });
};

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  localStorage.clear();
  moving.into = null;
  Object.assign(host, {
    devices: [self],
    recovery: 'missing',
    role: 'owner',
    joining: [],
    cli: cliState('running', true),
    before: async () => {},
  });
  pressed = [];
  requests = {
    count: 0,
    review: () => {},
    addPhone: () => pressed.push('addPhone'),
    addComputer: () => pressed.push('addComputer'),
  };
  onDesktop();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  stopLocalProbe();
  stopLocalProbe = () => {};
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** Opens Home anew, like a restart: only what is stored or read again is left. */
async function visit({
  phone = false,
  embedded = false,
  nothingRuns = false,
  agentsAllowed = true,
}: { phone?: boolean; embedded?: boolean; nothingRuns?: boolean; agentsAllowed?: boolean } = {}) {
  stopLocalProbe();
  stopLocalProbe = () => {};
  await act(async () => root.unmount());
  root = createRoot(container);
  store = createStore();
  store.set(currentWorkspaceSlugAtom, 'acme');
  host.cli = { ...host.cli, localAgentEnabled: agentsAllowed };
  store.set(localAgentEnabledAtom, agentsAllowed);
  stopLocalProbe = store.sub(localProbeEffectAtom, () => {});
  store.set(runtimeAtom, {
    accountId: ACCOUNT,
    workspaceId: WORKSPACE,
    workspaceSlug: 'acme',
    contentMode: 'e2ee',
    protectedMemberRole: { get: () => host.role, subscribe: () => () => {} },
  } as never);
  const platform = {
    ...createLocalPlatformProvider({
      session: createStaticStore({ status: 'authenticated', user: { id: ACCOUNT } }),
      workspaces: createStaticStore({
        status: 'ready',
        workspaces: [
          { id: WORKSPACE, name: 'Acme', slug: 'acme', role: 'owner' },
          // Opens here, too. What was found out about a workspace outlives a visit, so each
          // visit asks about another one.
          {
            id: `lab-${++visits}`,
            name: 'Lab',
            slug: 'lab',
            role: 'member',
            contentMode: 'e2ee',
            genesisHash: 'ab'.repeat(32),
          },
        ],
        activeWorkspaceId: WORKSPACE,
      }),
    }),
    e2eeWorkspaces: {
      runtime: {
        managementState: async () => {
          const { devices } = host;
          await host.before('ledger');
          return { devices };
        },
        status: async () => ({
          deviceKind: 'personal',
          hasDeviceCredential: true,
          memberRole: host.role,
        }),
        readIdentity: async () => {
          await host.before('access');
        },
        memberJoinRequests: async () => {
          await host.before('joining');
          return { items: host.joining, invitations: [], hasMore: false };
        },
        approveMemberJoin: async () => {
          host.devices = [...host.devices, chensMac];
          host.joining = [];
          return { admitted: true };
        },
        prepareLocalAgent: async () => ({
          pairingSessionId: 'session',
          protection: 'file',
          admitted: false,
        }),
        admitLocalAgent: async () => ({ admitted: true, ready: true }),
      },
    } as never,
  };
  const port = {
    plan: async () => {
      await host.before('recovery');
      const status =
        host.recovery === 'ready'
          ? { kind: 'verified', update: 1 }
          : { kind: host.recovery === 'unfinished' ? 'saved' : 'notSet' };
      return {
        hasVault: host.recovery !== 'missing',
        covered: [{ id: WORKSPACE, name: 'Acme', status }],
        uncovered: [],
      };
    },
    passkeyAvailable: async () => true,
    createWithPasskey: async () => {
      host.recovery = 'ready';
      return {
        outcome: 'created',
        vaultId: 'vault',
        backup: { outcome: 'Committed', recoverable: true },
      };
    },
  } as unknown as RecoveryPort;
  const Layout = phone ? ForceMobileLayoutProvider : ForceDesktopLayoutProvider;
  await act(async () =>
    root.render(
      withTestI18n(
        <RouterContextProvider router={router}>
          <PlatformContext.Provider value={platform}>
            <Provider store={store}>
              <E2eeRecoveryHostContext.Provider value={{ port }}>
                <E2eeDeviceRequestsContext.Provider value={requests}>
                  <Layout force>
                    {/* The layout asks for Home, too. */}
                    <E2eeJoinRequests workspaceId={WORKSPACE} accountId={ACCOUNT} />
                    <E2eeHomeNotices embedded={embedded} nothingRuns={nothingRuns} />
                  </Layout>
                </E2eeDeviceRequestsContext.Provider>
              </E2eeRecoveryHostContext.Provider>
            </Provider>
          </PlatformContext.Provider>
        </RouterContextProvider>,
        i18n
      )
    )
  );
}

const find = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const click = (id: string) =>
  act(async () => {
    const element = find(id);
    if (!element) throw new Error(`missing ${id}`);
    element.click();
  });
/** The cards on Home, from the top. */
const shown = () =>
  [...container.querySelectorAll('section')].map((section) => section.dataset.testid);
/** Each line of the card: its title, what it adds, and its check mark or button. */
const rows = () =>
  [...(find('e2ee-setup-card')?.querySelectorAll('li') ?? [])].map((row) =>
    [
      ...[...row.querySelectorAll('p')].map((copy) => copy.textContent),
      row.querySelector('[aria-label="common.done"]')
        ? 'done'
        : row.querySelector('button, a')?.textContent,
    ].join(' | ')
  );

const saved = 'e2ee.setup.recovery | e2ee.setup.recoveryDone | done';
const unsaved = 'e2ee.recoverySetup.titleNew';
const unsavedAtStake = 'e2ee.setup.recovery | e2ee.setup.stake.mac | e2ee.recovery.setUpShort';
const unsavedOwner = 'e2ee.setup.recovery | e2ee.setup.ownerStake.mac | e2ee.recovery.setUpShort';
const addPhone = 'e2ee.addPhone.actione2ee.setup.optional';
const secondDevice = 'e2ee.setup.onAnotherDevice | done';
const agentsOff = 'e2ee.localAgent.title | e2ee.localAgent.enable';
const agentsOn = 'e2ee.localAgent.on | done';
const team = 'organization.inviteMemberse2ee.setup.optional';
const teamDone = 'e2ee.setup.team | done';

describe('what waits on Home', () => {
  it.each(['ledger', 'recovery', 'joining', 'access', 'agents'] as const)(
    'shows nothing before the first answer about %s, so nothing is replaced',
    async (held) => {
      recordE2eeArrival(localStorage, ACCOUNT, WORKSPACE, 'created');
      const answer = Promise.withResolvers<void>();
      host.before = (asked) => (asked === held ? answer.promise : Promise.resolve());
      if (held === 'agents') host.cli = cliState('starting', false);
      await visit();
      expect(shown()).toEqual([]);
      await act(async () => {
        answer.resolve();
        if (held === 'agents') cliChanged(cliState('running', false));
      });
      expect(shown()).toEqual(['e2ee-setup-card']);
      expect(rows()).toEqual([
        unsavedAtStake,
        held === 'agents' ? agentsOff : agentsOn,
        addPhone,
        team,
      ]);
    }
  );

  it.each([
    ['ledger', [unsaved, agentsOn]],
    ['recovery', [agentsOn, addPhone, team]],
    ['joining', [unsavedAtStake, agentsOn, addPhone, team]],
    ['access', [unsavedAtStake, agentsOn, addPhone, team]],
    ['agents', [unsavedAtStake, addPhone, team]],
  ] as const)(
    'gives %s 5 seconds, then shows the rest and adds a late answer',
    async (held, rest) => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: NOW });
      recordE2eeArrival(localStorage, ACCOUNT, WORKSPACE, 'created');
      const answer = Promise.withResolvers<void>();
      host.before = (asked) => (asked === held ? answer.promise : Promise.resolve());
      if (held === 'agents') host.cli = cliState('starting', false);
      await visit();
      await act(async () => vi.advanceTimersByTime(4_999));
      expect(shown()).toEqual([]);
      await act(async () => vi.advanceTimersByTime(1));
      expect(rows()).toEqual(rest);
      const card = find('e2ee-setup-card');
      await act(async () => {
        answer.resolve();
        if (held === 'agents') cliChanged(cliState('running', false));
      });
      expect(rows()).toEqual([
        unsavedAtStake,
        held === 'agents' ? agentsOff : agentsOn,
        addPhone,
        team,
      ]);
      // The same card with one more line, not a new one in its place.
      expect(find('e2ee-setup-card')).toBe(card);
    }
  );

  it('leaves out what cannot be read instead of waiting for it', async () => {
    recordE2eeArrival(localStorage, ACCOUNT, WORKSPACE, 'created');
    host.cli = cliState('running', false);
    host.before = async () => {
      throw new Error('offline');
    };
    await visit();
    expect(rows()).toEqual([agentsOff]);
  });

  it('leads with a device nobody here allowed, and shows what comes next below it', async () => {
    recordE2eeArrival(localStorage, ACCOUNT, WORKSPACE, 'created');
    host.joining = [request];
    host.cli = cliState('running', false);
    // The first visit records the devices that are already there.
    await visit();
    host.devices = [self, laptop];
    await visit();
    // Whoever wants to join, and only then what is still open.
    expect(shown()).toEqual(['e2ee-new-device-notice', 'e2ee-join-request-notice']);
    await click('e2ee-join-later');
    expect(shown()).toEqual(['e2ee-new-device-notice', 'e2ee-setup-card']);
    // The phone that restored Acme sends the person to this line.
    expect(rows()).toContain(agentsOff);
  });

  it('identifies an unnamed device immediately and keeps it after review until the ledger drops it', async () => {
    await visit();
    host.devices = [self, laptop];
    await visit();
    const notice = find('e2ee-new-device-notice');
    expect(notice?.textContent).toContain('2b2b2b2b');
    expect(notice?.textContent).not.toContain('e2ee.newDevice.when');
    await click('e2ee-new-device-notice-review');
    expect(store.get(settingsDialogOpenAtom)).toBe(true);
    expect(store.get(settingsActiveTabAtom)).toBe('encryption');
    expect(store.get(settingsEncryptionSectionAtom)).toBe('devices');
    // Opening the list has removed nothing.
    expect(shown()).toContain('e2ee-new-device-notice');
    await visit();
    expect(shown()).toContain('e2ee-new-device-notice');
    host.devices = [self];
    await act(async () => notifyE2eeLedgerChanged(ACCOUNT, WORKSPACE));
    expect(shown()).not.toContain('e2ee-new-device-notice');
    // Another member's device is theirs to answer for: looking at it is enough.
    host.devices = [self, chensMac];
    await act(async () => notifyE2eeLedgerChanged(ACCOUNT, WORKSPACE));
    expect(shown()).toContain('e2ee-new-device-notice');
    await click('e2ee-new-device-notice-review');
    expect(shown()).not.toContain('e2ee-new-device-notice');
  });

  it('asks about agents by itself while a local workspace moves here, whatever else shows', async () => {
    host.cli = cliState('running', false);
    await visit();
    host.devices = [self, laptop];
    moving.into = WORKSPACE;
    await visit();
    expect(shown()).toEqual(['e2ee-new-device-notice', 'e2ee-setup-card']);
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain(
      'e2ee.localAgent.confirm'
    );
  });

  it('asks about someone who wants to join by itself, whatever else shows or arrives', async () => {
    const asked = () =>
      document.querySelector<HTMLElement>('[data-testid="e2ee-join-question"]')?.dataset.requestId;
    host.joining = [request];
    await visit();
    expect(asked()).toBe(request.requestId);
    // News that ranks before their card moves it down, but does not close the question.
    host.devices = [self, laptop];
    await act(async () => notifyE2eeLedgerChanged(ACCOUNT, WORKSPACE));
    expect(shown()).toEqual(['e2ee-new-device-notice', 'e2ee-join-request-notice']);
    expect(asked()).toBe(request.requestId);
    await visit();
    expect(shown()).toEqual(['e2ee-new-device-notice', 'e2ee-join-request-notice']);
    expect(asked()).toBe(request.requestId);
  });

  it('keeps only the agents where a chat starts inside another page', async () => {
    recordE2eeArrival(localStorage, ACCOUNT, WORKSPACE, 'created');
    host.cli = cliState('running', false);
    await visit({ embedded: true });
    expect(shown()).toEqual(['e2ee-agents-offer']);
  });
});

describe('the setup card', () => {
  it.each([
    ['created here', 'created', {}, [unsavedAtStake, agentsOn, addPhone, team]],
    [
      'created, with everything read as done',
      'created',
      { recovery: 'ready', devices: [self, laptop] },
      [saved, agentsOn, secondDevice, team],
    ],
    [
      // Neither an own machine nor another member's device is this person's second device.
      // Someone else opens the workspace too, but cannot let its owner in again.
      'created, with a machine and another member',
      'created',
      { devices: [self, device('4d', { kind: 'machine' }), chensMac] },
      [unsavedOwner, agentsOn, addPhone, teamDone],
    ],
    [
      'created, and owned by someone else by now',
      'created',
      { role: 'admin', devices: [self, chensMac] },
      [unsaved, agentsOn, addPhone, teamDone],
    ],
    [
      'joined, and an admin by now',
      'joined',
      { role: 'admin', devices: [self, chensMac] },
      [unsaved, agentsOn, addPhone],
    ],
    [
      'joined',
      'joined',
      { role: 'member', devices: [self, chensMac], cli: cliState('running', false) },
      [unsaved, agentsOff, addPhone],
    ],
    [
      'let in by another device',
      'linked',
      { recovery: 'ready', devices: [self, laptop], cli: cliState('running', false) },
      [agentsOff],
    ],
  ] as const)('%s: lists what the hosts say', async (_, arrival, answers, expected) => {
    recordE2eeArrival(localStorage, ACCOUNT, WORKSPACE, arrival);
    Object.assign(host, answers);
    // A first visit takes the devices it finds as known, so none of them is news.
    await visit();
    expect(rows()).toEqual(expected);
    expect(find('e2ee-setup-card')?.getAttribute('aria-label')).toBe(
      arrival === 'linked' ? 'e2ee.setup.titleComputer' : 'e2ee.setup.title'
    );
  });

  it.each([
    // Another device set it up, or this one was restored from it: the ledger tells.
    ['nothing on a device that was let in', 'elsewhere', 'linked', [self, recoveryDevice], []],
    ['nothing on a restored device', 'elsewhere', undefined, [self, recoveryDevice], []],
    [
      'nothing of recovery that only the ledger lists, where the workspace was created',
      'elsewhere',
      'created',
      [self, recoveryDevice],
      [agentsOn, addPhone, team],
    ],
    // Someone else's recovery saves nothing of this person's.
    [
      'that it is missing while only another member has one',
      'elsewhere',
      'created',
      [self, chensMac, device('8e', { kind: 'recovery', cryptoUserId: 'chen' })],
      [unsavedOwner, agentsOn, addPhone, teamDone],
    ],
    // The backup is gone, and what the ledger still lists opens nothing.
    [
      'that it is missing without any backup',
      'missing',
      'linked',
      [self, recoveryDevice],
      [unsavedAtStake, agentsOn],
    ],
    // Here this device knows better than the ledger.
    [
      'that it is missing while its own backup was never tested',
      'unfinished',
      'linked',
      [self, recoveryDevice],
      [unsavedAtStake, agentsOn],
    ],
  ] as const)('says %s', async (_, recovery, arrival, devices, expected) => {
    if (arrival) recordE2eeArrival(localStorage, ACCOUNT, WORKSPACE, arrival);
    Object.assign(host, { recovery, devices });
    await visit();
    expect(rows()).toEqual(expected);
    expect(shown()).toEqual(expected.length ? ['e2ee-setup-card'] : []);
  });

  it('says that recovery is missing while the ledger that knows better cannot be read', async () => {
    host.recovery = 'elsewhere';
    host.before = async (asked) => {
      if (asked === 'ledger') throw new Error('offline');
    };
    await visit();
    expect(rows()).toEqual([unsaved]);
  });

  it('never takes back a missing recovery that a slow ledger answers', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: NOW });
    const ledger = Promise.withResolvers<void>();
    Object.assign(host, { recovery: 'elsewhere', devices: [self, recoveryDevice] });
    host.before = (asked) => (asked === 'ledger' ? ledger.promise : Promise.resolve());
    await visit();
    await act(async () => vi.advanceTimersByTime(5_000));
    expect(shown()).toEqual([]);
    await act(async () => ledger.resolve());
    expect(shown()).toEqual([]);
  });

  it('keeps the newest ledger when an earlier read answers after it', async () => {
    const slow = Promise.withResolvers<void>();
    const ledgerReads = [slow.promise];
    host.recovery = 'elsewhere';
    host.before = async (asked) => {
      if (asked === 'ledger') await ledgerReads.shift();
    };
    await visit();
    host.devices = [self, recoveryDevice];
    await act(async () => notifyE2eeLedgerChanged(ACCOUNT, WORKSPACE));
    expect(rows()).toEqual([]);
    await act(async () => slow.resolve());
    expect(rows()).toEqual([]);
  });

  it('keeps the ledger another visit read when its own read fails', async () => {
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const ledgerReads = [first.promise, undefined, second.promise];
    Object.assign(host, { recovery: 'elsewhere', devices: [self, recoveryDevice] });
    host.before = async (asked) => {
      if (asked === 'ledger') await ledgerReads.shift();
    };
    await visit();
    const open = store.get(runtimeAtom)!;
    const go = (workspaceId: string) =>
      act(async () => store.set(runtimeAtom, { ...open, workspaceId } as never));
    await go('lab');
    await go(WORKSPACE);
    await act(async () => first.resolve());
    await act(async () => second.reject(new Error('offline')));
    expect(rows()).toEqual([]);
  });

  it('disappears once every line is done', async () => {
    recordE2eeArrival(localStorage, ACCOUNT, WORKSPACE, 'created');
    host.recovery = 'ready';
    host.devices = [self, chensMac];
    await visit();
    expect(rows()).toEqual([saved, agentsOn, addPhone, teamDone]);
    host.devices = [self, chensMac, laptop];
    await visit();
    await click('e2ee-new-device-notice-ok');
    expect(shown()).toEqual([]);
  });

  it('ticks the agents once they say that they run here, not for the click', async () => {
    recordE2eeArrival(localStorage, ACCOUNT, WORKSPACE, 'created');
    host.cli = cliState('running', false);
    await visit();
    expect(rows()[1]).toBe(agentsOff);
    const turnOn = async (scope: ParentNode | null) =>
      act(async () =>
        [...scope!.querySelectorAll('button')]
          .find((button) => /localAgent\.(enable|allow)$/.test(button.textContent))!
          .click()
      );
    await turnOn(container);
    await turnOn(document.querySelector('[role="alertdialog"]'));
    expect(rows()[1]).toBe('e2ee.localAgent.title | ');
    expect(find('e2ee-setup-card')?.textContent).toContain('e2ee.localAgent.starting');
    await act(async () => cliChanged(cliState('running', true)));
    expect(rows()[1]).toBe(agentsOn);
  });

  it('shows what is done on the first visit, and folds it from the second on', async () => {
    const toggle = () => find('e2ee-setup-card')!.querySelector('[aria-expanded]')!;
    const expanded = () => toggle().getAttribute('aria-expanded');
    recordE2eeArrival(localStorage, ACCOUNT, WORKSPACE, 'created');
    await visit();
    expect(expanded()).toBe('true');
    // What gets done meanwhile stays, too.
    host.recovery = 'elsewhere';
    host.devices = [self, recoveryDevice];
    await act(async () => notifyE2eeLedgerChanged(ACCOUNT, WORKSPACE));
    expect(expanded()).toBe('true');
    await visit();
    expect(expanded()).toBe('false');
    await act(async () => (toggle() as HTMLElement).click());
    expect(expanded()).toBe('true');
    // Another account on this device has not seen it.
    expect(readE2eeSetup(localStorage, 'chen', WORKSPACE).seen).toBeUndefined();
  });

  it('stops asking for recovery that another device sets up meanwhile, without ticking it', async () => {
    recordE2eeArrival(localStorage, ACCOUNT, WORKSPACE, 'created');
    await visit();
    expect(rows()[0]).toBe(unsavedAtStake);
    host.recovery = 'elsewhere';
    host.devices = [self, recoveryDevice];
    await act(async () => notifyE2eeLedgerChanged(ACCOUNT, WORKSPACE));
    expect(rows()).toEqual([agentsOn, addPhone, team]);
  });

  it('ticks the team as soon as someone is let in from here', async () => {
    recordE2eeArrival(localStorage, ACCOUNT, WORKSPACE, 'created');
    await visit();
    expect(rows()).toEqual([unsavedAtStake, agentsOn, addPhone, team]);
    host.joining = [request];
    await visit();
    await act(async () =>
      document.querySelector<HTMLElement>('[data-testid="e2ee-join-approve"]')!.click()
    );
    // Whoever this device let in is no news to it.
    expect(shown()).toEqual(['e2ee-setup-card']);
    expect(rows()).toEqual([unsavedOwner, agentsOn, addPhone, teamDone]);
  });

  it('finishes each line right here', async () => {
    recordE2eeArrival(localStorage, ACCOUNT, WORKSPACE, 'created');
    await visit();
    await click('e2ee-setup-device');
    expect(pressed).toEqual(['addPhone']);
    await click('e2ee-setup-team');
    expect(store.get(settingsActiveTabAtom)).toBe('people');
    expect(rows()[0]).toBe(unsavedAtStake);
    await click('e2ee-setup-recovery');
    await act(async () =>
      document
        .querySelector<HTMLElement>('[role="dialog"] [data-testid="e2ee-recovery-setup-continue"]')!
        .click()
    );
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(rows()[0]).toBe(saved);

    vi.unstubAllGlobals();
    await visit({ phone: true });
    expect(rows()).toContain('e2ee.setup.addComputere2ee.setup.optional');
    await click('e2ee-setup-device');
    expect(pressed).toEqual(['addPhone', 'addComputer']);
  });

  it('offers no second device where this one cannot let it in', async () => {
    recordE2eeArrival(localStorage, ACCOUNT, WORKSPACE, 'created');
    requests = { count: 0, review: () => {} };
    await visit();
    expect(rows()).toEqual([unsavedAtStake, agentsOn, team]);
  });

  it('starts with the app in a browser, except where the app cannot open it', async () => {
    vi.unstubAllGlobals();
    recordE2eeArrival(localStorage, ACCOUNT, WORKSPACE, 'joined');
    await visit();
    expect(rows()[0]).toBe('e2ee.setup.app | e2ee.setup.appHelp | e2ee.setup.downloadApp');
    expect(find('e2ee-setup-app')?.getAttribute('href')).toBe(getDownloadPageUrl('en'));

    requests = { ...requests, moveToApp: () => pressed.push('moveToApp') };
    await visit();
    await click('e2ee-setup-app');
    expect(pressed).toEqual(['moveToApp']);

    vi.stubGlobal('navigator', { ...navigator, userAgent: 'Mozilla/5.0 (Linux; Android 16)' });
    await visit({ phone: true });
    expect(find('e2ee-setup-app')).toBeNull();
    expect(rows()).toContain('e2ee.setup.addComputere2ee.setup.optional');
  });

  it('stays hidden for 7 days, then for 30, while the workspace hangs on this device', async () => {
    recordE2eeArrival(localStorage, ACCOUNT, WORKSPACE, 'created');
    await visit();
    for (const days of [7, 30, 30]) {
      expect(shown()).toEqual(['e2ee-setup-card']);
      await click('e2ee-setup-card-hide');
      expect(shown()).toEqual([]);
      // A completed creation or join that is reported again brings nothing back.
      recordE2eeArrival(localStorage, ACCOUNT, WORKSPACE, 'created');
      vi.setSystemTime(Date.now() + days * DAY - 1);
      await visit();
      expect(shown()).toEqual([]);
      vi.setSystemTime(Date.now() + 1);
      await visit();
    }
    expect(shown()).toEqual(['e2ee-setup-card']);
  });

  it.each([
    ['recovery is saved', { recovery: 'ready' }],
    ['recovery is saved elsewhere', { recovery: 'elsewhere', devices: [self, recoveryDevice] }],
    ['another device opens it', { devices: [self, laptop] }],
  ])('stays hidden for good once %s', async (_, safe) => {
    recordE2eeArrival(localStorage, ACCOUNT, WORKSPACE, 'created');
    await visit();
    await click('e2ee-setup-card-hide');
    Object.assign(host, safe);
    vi.setSystemTime(Date.now() + 365 * DAY);
    await visit();
    expect(find('e2ee-setup-card')).toBeNull();
  });

  it('still offers agents after Hide while nothing here runs a chat', async () => {
    recordE2eeArrival(localStorage, ACCOUNT, WORKSPACE, 'created');
    host.cli = cliState('running', false);
    await visit();
    await click('e2ee-setup-card-hide');
    expect(shown()).toEqual([]);
    await visit({ nothingRuns: true });
    expect(shown()).toEqual(['e2ee-agents-offer']);
  });

  it('says that agents are off on this computer only where nothing else runs them', async () => {
    await visit({ agentsAllowed: false });
    expect(find('e2ee-local-agent-off-settings')).toBeNull();
    for (const embedded of [false, true]) {
      await visit({ agentsAllowed: false, nothingRuns: true, embedded });
      expect(container.textContent).toContain('localAgent.disabled.title');
      await click('e2ee-local-agent-off-settings');
      expect(store.get(settingsDialogOpenAtom)).toBe(true);
      expect(store.get(settingsActiveTabAtom)).toBe('preferences');
    }
  });
});

describe('a workspace from before the card', () => {
  const REMINDER_CLOSED = `lody.e2ee.recoveryNoticeDismissed.v1:${ACCOUNT}:${WORKSPACE}`;
  const OFFER = `lody.e2ee.addPhonePrompt.v1:${ACCOUNT}:${WORKSPACE}`;
  it.each([
    ['keeps reminding of missing recovery', {}, 'missing', [unsavedAtStake]],
    ['says nothing where recovery is saved', {}, 'ready', []],
    ['stays closed after the old reminder was closed', { [REMINDER_CLOSED]: '1' }, 'missing', []],
    [
      'stays closed when a phone had been suggested, too',
      { [REMINDER_CLOSED]: '1', [OFFER]: 'offered' },
      'missing',
      [],
    ],
    [
      'keeps suggesting the phone it had suggested',
      { [OFFER]: 'offered' },
      'missing',
      [unsavedAtStake, agentsOn, addPhone, team],
    ],
    ['reads a finished suggestion as an old workspace', { [OFFER]: 'done' }, 'ready', []],
  ] as const)('%s', async (_, stored, recovery, expected) => {
    for (const [key, value] of Object.entries(stored)) localStorage.setItem(key, value);
    host.recovery = recovery;
    await visit();
    expect(rows()).toEqual(expected);
  });
});
