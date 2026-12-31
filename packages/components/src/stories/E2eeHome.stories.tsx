import type { Meta, StoryObj } from '@storybook/react';
import { createStore, Provider } from 'jotai';
import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { userEvent, within } from 'storybook/test';
import {
  createLocalPlatformProvider,
  createStaticStore,
  type E2eeManagementState,
} from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';
import type { ElectronCliState, MachineId } from '@lody/shared';
import { Toast } from '@lody/ui';
import { localAgentEnabledAtom, localProbeEffectAtom } from '@/atoms/local-probe';
import { runtimeAtom } from '@/atoms/runtime';
import { ChatLandingView } from '@/components/chat/chat-landing-view';
import { E2eeFirstTaskList } from '@/components/e2ee/e2ee-first-task-list';
import { E2eeHomeNotices } from '@/components/e2ee-home-notices';
import { LOCAL_AGENT_RECHECK_DELAYS_MS } from '@/components/e2ee-local-agent-approval';
import { MobileHomeScreen } from '@/components/mobile/mobile-home-screen';
import { E2eeDeviceRequestsContext } from '@/components/pages/e2ee-device-requests';
import { E2eeRecoveryHostContext } from '@/components/settings/e2ee/recovery-port';
import { ForceDesktopLayoutProvider, ForceMobileLayoutProvider } from '@/hooks/use-mobile';
import { markE2eeSetupSeen, recordE2eeArrival, type E2eeArrival } from '@/lib/e2ee-setup-state';
import { newE2eeDeviceAlerts } from '@/lib/e2ee-new-device-alert';
import { toastManager } from '@/lib/toast';
import { isSyntheticPhone, syntheticDevice } from './synthetic-device';
import { syntheticRecoveryPort } from './synthetic-recovery-port';

const ACCOUNT = 'story-lin';
const WORKSPACE = 'story-acme';
const id = (byte: string) => byte.repeat(32);
type Device = E2eeManagementState['devices'][number];
const device = (byte: string, extra: Partial<Device> = {}): Device => ({
  key: id(byte),
  deviceId: id(byte),
  kind: 'personal',
  machineId: null,
  self: false,
  mayRevoke: true,
  cryptoUserId: ACCOUNT,
  ...extra,
});
const thisDevice = device('1a', { self: true });
const macBookAir = device('2b');
const iPhone = device('4d');
/** It has not said its name yet. */
const unnamed = device('5e');
const chensMac = device('3c', { cryptoUserId: 'story-chen' });
const recoveryDevice = device('9f', { kind: 'recovery' });
const linDesktop = { id: 'story-lin-desktop' as MachineId, name: 'lin-desktop', isOnline: true };

type HomeProps = {
  /** The app or a browser, on a computer or a phone. */
  on: 'mac' | 'iphone' | 'browser' | 'iphone-browser';
  /** How this device came into the workspace; left out for one that was there before. */
  arrival?: E2eeArrival;
  /** `elsewhere`: another device set it up, so only the ledger knows. */
  recovery?: 'ready' | 'elsewhere' | 'missing' | 'loading';
  /** `slow`: allowed, but not started; `late`: and no automatic check is left; `failing`:
   * the approval itself fails; `disabled`: turned off for the whole computer. */
  agents?: 'running' | 'off' | 'slow' | 'late' | 'failing' | 'disabled';
  /** The card was on screen here before. */
  returning?: boolean;
  devices?: readonly Device[];
  /** Devices that were already there at the last visit; the others are news. */
  seen?: readonly Device[];
  name?: string;
  children?: (notices: ReactNode, settling: boolean) => ReactNode;
};

const never = () => new Promise<never>(() => {});
const status = {
  workspaceId: WORKSPACE,
  genesisHash: id('00'),
  length: 1,
  headHash: id('00'),
  stateDigest: id('00'),
  position: null,
  epoch: 0,
  rotationRequired: false,
  deviceKind: 'personal',
  hasCurrentKey: true,
  hasDeviceCredential: true,
  continuityPending: false,
};

/** The encrypted Home over a synthetic host: what shows is what the app would show. */
function Home(props: HomeProps) {
  const {
    arrival,
    recovery = 'ready',
    agents = 'running',
    devices = [thisDevice],
    name = 'Acme',
    children = (notices) => (
      <div
        style={{ maxWidth: isSyntheticPhone(props.on) ? 390 : 768, margin: '0 auto', padding: 16 }}
      >
        {notices}
      </div>
    ),
  } = props;
  const [platform] = useState(() => ({
    ...createLocalPlatformProvider({
      session: createStaticStore({
        status: 'authenticated',
        user: { id: ACCOUNT, name: 'Lin Xiao', email: 'lin@example.com', image: null },
      }),
      workspaces: createStaticStore({
        status: 'ready',
        workspaces: [{ id: WORKSPACE, name, slug: 'acme', role: 'owner' }],
        activeWorkspaceId: WORKSPACE,
      }),
    }),
    // Partial host: only what Home reads.
    e2eeWorkspaces: {
      runtime: {
        managementState: async () => ({ devices }),
        status: async () => status,
        prepareLocalAgent: async () => ({
          pairingSessionId: 'story-session',
          protection: 'file',
          admitted: false,
        }),
        admitLocalAgent: async () => {
          if (agents === 'failing') throw new Error('synthetic failure');
          return { admitted: true, ready: agents !== 'slow' && agents !== 'late' };
        },
      },
    } as never,
  }));
  const [store] = useState(() => {
    if (arrival) recordE2eeArrival(localStorage, ACCOUNT, WORKSPACE, arrival);
    if (props.returning) markE2eeSetupSeen(localStorage, ACCOUNT, WORKSPACE);
    if (props.seen) newE2eeDeviceAlerts(localStorage, ACCOUNT, WORKSPACE, [...props.seen]);
    const created = createStore();
    created.set(localAgentEnabledAtom, agents !== 'disabled');
    // Partial runtime: Home reads its identity, this device's role and the device notes.
    created.set(runtimeAtom, {
      accountId: ACCOUNT,
      workspaceId: WORKSPACE,
      contentMode: 'e2ee',
      protectedMemberRole: {
        get: () => (arrival === 'joined' ? 'member' : 'owner'),
        subscribe: () => () => {},
      },
      repo: {
        openFlockDoc: async () => ({
          flock: {
            scan: () =>
              [
                { device: macBookAir, label: 'MacBook Air' },
                { device: iPhone, label: 'iPhone 16' },
              ].map(({ device: { deviceId }, label }) => ({
                key: ['approved', deviceId],
                value: { v: 1, label, at: Date.now() },
              })),
            subscribe: () => () => {},
          },
          joinRoom: never,
        }),
      },
    } as never);
    return created;
  });
  useEffect(() => store.sub(localProbeEffectAtom, () => {}), [store]);
  // Setting recovery up from the card finishes at once.
  const [backup] = useState({ saved: recovery === 'ready' });
  const hasVault = () => backup.saved || recovery === 'elsewhere';
  const [settled, setSettled] = useState(false);
  const notices = (
    <E2eeHomeNotices
      nothingRuns={agents === 'off' || agents === 'disabled'}
      onSettled={() => setSettled(true)}
    />
  );
  const Layout = isSyntheticPhone(props.on)
    ? ForceMobileLayoutProvider
    : ForceDesktopLayoutProvider;
  return (
    <PlatformContext.Provider value={platform}>
      <Provider store={store}>
        <E2eeRecoveryHostContext.Provider
          value={{
            port: syntheticRecoveryPort({
              plan:
                recovery === 'loading'
                  ? never
                  : async () => ({
                      hasVault: hasVault(),
                      replacing: false,
                      covered: [
                        {
                          id: WORKSPACE,
                          name,
                          status: backup.saved
                            ? { kind: 'verified', update: 1 }
                            : { kind: 'notSet' },
                        },
                      ],
                      uncovered: [],
                    }),
              createWithPasskey: async () => {
                backup.saved = true;
                return {
                  outcome: 'created',
                  vaultId: 'story-vault',
                  backup: { outcome: 'Committed', recoverable: true },
                } as never;
              },
            }),
          }}
        >
          <E2eeDeviceRequestsContext.Provider
            value={{
              count: 0,
              review: () => {},
              addPhone: () => {},
              addComputer: () => {},
            }}
          >
            <Layout force>{children(notices, !settled)}</Layout>
            <Toast.Provider manager={toastManager} timeout={0} />
          </E2eeDeviceRequestsContext.Provider>
        </E2eeRecoveryHostContext.Provider>
      </Provider>
    </PlatformContext.Provider>
  );
}

function Landing({
  notices,
  settling,
  noAgent = false,
}: {
  notices: ReactNode;
  settling: boolean;
  noAgent?: boolean;
}) {
  const { t } = useTranslation();
  const [prompt, setPrompt] = useState('');
  return (
    <div style={{ height: '100dvh' }}>
      <ChatLandingView
        tone="light"
        title="What are we working on?"
        promptValue={prompt}
        onPromptChange={setPrompt}
        promptPlaceholder="Ask an agent"
        homeNotices={notices}
        settling={settling}
        hintType={noAgent ? 'no-agent-config' : null}
        hintNoAgentConfigMessage={t('e2ee.firstTask.computerReady')}
        hintGoToSettingsLabel={t('e2ee.firstTask.agent')}
      />
    </div>
  );
}

const meta = {
  title: 'Pages/EncryptedWorkspace/Home',
  component: Home,
  parameters: { layout: 'fullscreen' },
  beforeEach: ({ args }) => {
    for (const key of Object.keys(localStorage))
      if (key.includes(WORKSPACE)) localStorage.removeItem(key);
    toastManager.close();
    const { setTimeout } = window;
    const restore = syntheticDevice(args.on);
    // The automatic checks run at once, so that they are soon used up.
    if (args.agents === 'late')
      window.setTimeout = ((run: () => void, ms = 0) =>
        setTimeout(run, LOCAL_AGENT_RECHECK_DELAYS_MS.includes(ms) ? 0 : ms)) as typeof setTimeout;
    if (args.on === 'mac') {
      const cli: ElectronCliState = {
        phase: 'running',
        desiredState: 'running',
        localAgentEnabled: args.agents !== 'disabled',
        updatedAtMs: 0,
        preventSleepEnabled: false,
        runtime: {
          schemaVersion: 1,
          phase: 'running',
          startupStage: 'ready',
          pid: 1,
          updatedAtMs: 0,
          issues: [],
          connectedWorkspaces:
            args.agents && args.agents !== 'running'
              ? []
              : [
                  {
                    id: WORKSPACE,
                    name: 'Acme',
                    slug: 'acme',
                    role: 'owner',
                    backendConnection: 'connected',
                  },
                ],
        },
      };
      window.ipc = {
        invoke: async (channel) => (channel === 'cli.getState' ? cli : undefined),
        on: () => () => {},
        send: () => {},
      };
    }
    return () => {
      window.setTimeout = setTimeout;
      restore();
    };
  },
} satisfies Meta<typeof Home>;
export default meta;
type Story = StoryObj<typeof meta>;
const created = { on: 'mac', arrival: 'created' } as const;
const press = async (name: string, scope = document.body) =>
  userEvent.click(await within(scope).findByRole('button', { name }));

export const Created: Story = { args: created };
export const CreatedOnPhone: Story = { args: { ...created, on: 'iphone' } };
/** Another workspace starts with the same card. */
export const CreatedWithoutRecovery: Story = { args: { ...created, recovery: 'missing' } };
export const CreatedOnPhoneWithoutRecovery: Story = {
  args: { ...created, on: 'iphone', recovery: 'missing' },
};
/** Another device set recovery up: the ledger lists it, which does not prove that it works. */
export const RecoverySetUpElsewhere: Story = {
  args: {
    ...created,
    recovery: 'elsewhere',
    devices: [thisDevice, recoveryDevice],
    seen: [thisDevice],
  },
};
/** Others open Acme, too, but nobody can invite its owner again. */
export const OwnerWithTeam: Story = {
  args: { ...created, recovery: 'missing', devices: [thisDevice, chensMac] },
};
export const OwnerWithTeamOnPhone: Story = { args: { ...OwnerWithTeam.args, on: 'iphone' } };
export const AgentsOff: Story = { args: { ...created, agents: 'off' } };
/** Turned off in Settings, for every workspace. */
export const AgentsDisabled: Story = {
  args: { ...created, recovery: 'missing', agents: 'disabled' },
};
/** Its question. */
export const AgentsQuestion: Story = {
  args: { ...created, agents: 'off' },
  play: () => press('Turn on'),
};
/** Allowed; the agent still has to open the workspace. */
export const AgentsStarting: Story = {
  args: { ...created, recovery: 'missing', agents: 'off' },
  play: async (context) => {
    await AgentsQuestion.play?.(context);
    await press('Turn on', await within(document.body).findByRole('alertdialog'));
  },
};
/** From the second visit on, what is done starts folded. */
export const CreatedSecondVisit: Story = {
  args: { ...created, recovery: 'missing', returning: true },
};
/** Allowed, and still checked automatically. */
export const AgentsNotRunning: Story = {
  args: { ...created, agents: 'slow' },
  play: async () => {
    await press('Turn on');
    await press('Turn on', await within(document.body).findByRole('alertdialog'));
  },
};
/** The automatic checks are used up. */
export const AgentsChecksUsedUp: Story = {
  args: { ...created, agents: 'late' },
  play: AgentsNotRunning.play,
};
/** The person's own check found nothing, either. */
export const AgentsStillNotRunning: Story = {
  args: { ...created, agents: 'late' },
  play: async (context) => {
    await AgentsNotRunning.play?.(context);
    await press('Check again');
  },
};
/** The approval itself failed. */
export const AgentsFailed: Story = {
  args: { ...created, agents: 'failing' },
  play: AgentsNotRunning.play,
};
export const Joined: Story = {
  args: {
    on: 'mac',
    arrival: 'joined',
    recovery: 'missing',
    agents: 'off',
    devices: [thisDevice, chensMac],
  },
};
export const JoinedInBrowser: Story = {
  args: { ...Joined.args, on: 'browser' },
};
export const JoinedInPhoneBrowser: Story = {
  args: { ...Joined.args, on: 'iphone-browser' },
};
export const LetIn: Story = {
  args: { on: 'mac', arrival: 'linked', agents: 'off', devices: [thisDevice, macBookAir] },
};
/** A phone was added; recovery is still open and another device keeps Acme. */
export const SecondDeviceDone: Story = {
  args: { ...created, recovery: 'missing', devices: [thisDevice, macBookAir] },
};
/** A workspace from before the card, whose old reminder was never closed. */
export const RecoveryReminder: Story = { args: { on: 'mac', recovery: 'missing' } };
/** Hide was pressed, but nothing can run a chat until agents are on. */
export const AgentsAfterHide: Story = {
  args: { ...created, agents: 'off' },
  play: () => press('Hide'),
};
export const LongName: Story = {
  args: {
    ...created,
    recovery: 'missing',
    agents: 'off',
    name: 'International Research and Development Cooperative of Northern Provinces',
  },
};
export const NewDevice: Story = {
  args: { on: 'iphone', arrival: 'created', devices: [thisDevice, macBookAir], seen: [thisDevice] },
};
/** A device that has not said its name yet. */
export const NewDeviceWithoutName: Story = {
  args: { ...NewDevice.args, devices: [thisDevice, unnamed] },
};
/** The phone was let in by recovery and sends the person to "Turn on" here. */
export const NewDeviceAboveTheCard: Story = {
  args: {
    ...created,
    recovery: 'missing',
    agents: 'off',
    devices: [thisDevice, iPhone],
    seen: [thisDevice],
    children: (notices, settling) => <Landing notices={notices} settling={settling} />,
  },
};
export const AgentsOnAnotherComputer: Story = {
  args: {
    on: 'iphone',
    arrival: 'created',
    devices: [thisDevice, { ...macBookAir, kind: 'machine' }],
    seen: [thisDevice],
  },
};
/** The phone's Home once a computer runs agents. */
export const OnThePhone: Story = {
  args: {
    ...created,
    on: 'iphone',
    recovery: 'missing',
    children: (notices) => (
      <div style={{ height: '100dvh' }}>
        <MobileHomeScreen
          workspace={{ id: WORKSPACE, name: 'Acme' }}
          notices={notices}
          firstTask={
            <E2eeFirstTaskList
              machines={[linDesktop]}
              presenceSynced
              agents={[]}
              hasProject={false}
              onChooseAgent={() => {}}
              onAddProject={() => {}}
              onNewChat={() => {}}
            />
          }
          machines={[linDesktop]}
          selectedTab="chat"
          localProjects={[]}
          githubRepositories={[]}
          chats={[]}
          onNewChat={() => {}}
        />
      </div>
    ),
  },
};
const setUpRecovery = async () => {
  await press('Set up');
  await press('Set up with a passkey');
};
/** Recovery was just set up; the rest of the card is still open. */
export const RecoveryDoneCardStays: Story = { args: OnThePhone.args, play: setUpRecovery };
/** Recovery was just set up; the card has nothing left. */
export const RecoveryDone: Story = {
  args: { ...OnThePhone.args, arrival: 'linked' },
  play: setUpRecovery,
};
/** The full card above the composer. */
export const OnTheLanding: Story = {
  args: {
    ...created,
    recovery: 'missing',
    agents: 'off',
    children: (notices, settling) => <Landing notices={notices} settling={settling} />,
  },
};
/** Type while the recovery read is still pending. The other rows appear after five seconds. */
export const WaitingForRecovery: Story = {
  args: { ...OnTheLanding.args, recovery: 'loading' },
};
/** Agents may run here, but none is chosen yet. */
export const NoAgentChosen: Story = {
  args: {
    ...created,
    children: (notices, settling) => <Landing notices={notices} settling={settling} noAgent />,
  },
};
