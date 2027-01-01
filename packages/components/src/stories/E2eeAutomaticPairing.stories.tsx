import type { Meta, StoryObj } from '@storybook/react';
import { getDefaultStore } from 'jotai';
import { useState } from 'react';
import { expect, userEvent, waitFor, within } from 'storybook/test';
import type {
  E2eeAccountPairingRequestState,
  E2eeAutomaticPairingState,
  E2eeWorkspaceRuntime,
} from '@lody/platform';
import { Toast } from '@lody/ui';
import { browserOnlineAtom } from '@/atoms/control-connection';
import { E2eeAutomaticPairingPage } from '@/components/pages/e2ee-automatic-pairing';
import { E2eeRecoveryHostContext } from '@/components/settings/e2ee/recovery-port';
import { ForceDesktopLayoutProvider, ForceMobileLayoutProvider } from '@/hooks/use-mobile';
import { toastManager } from '@/lib/toast';
import { syntheticCamera } from './synthetic-camera';
import { isSyntheticPhone, syntheticDevice, type SyntheticDevice } from './synthetic-device';
import { syntheticRecoveryPort } from './synthetic-recovery-port';

/** Synthetic one-time codes (packages/e2ee-core/test/pairing-vector.json), never a secret. */
const CODE = '50M6-HA79-55MT-KTHA-DANE-PAVB-NF38';
const NEW_CODE = '070W-3GE1-R70W-3GE1-R70W-3GE1-R7H5';
const payload = (code: string) => `lody://pair/${code.replaceAll('-', '')}`;
const ACME = { workspaceId: 'story-acme', name: 'Acme' };
const STUDIO = { workspaceId: 'story-studio', name: 'Studio' };
const refusal = (code: string) => Object.assign(new Error(`e2ee_${code}`), { code });
const browser = new EventTarget();
type Request = E2eeAccountPairingRequestState;
type Row = Request['workspaces'][number];

/** What the other device ticked, and what of it arrived. */
const row = (
  workspace: typeof ACME,
  state: Row['state'] = 'pending',
  approval: Row['approval'] = 'waiting'
): Row => ({ ...workspace, state, approval });

type HostProps = {
  on: SyntheticDevice;
  /** What the request this device announced came to. */
  phase?: E2eeAutomaticPairingState['phase'];
  workspaces?: readonly Row[];
  /** What becomes of a code from the other screen. */
  answer?: Partial<Request> | Error;
  /** An earlier request of this device, for another workspace, is still open. */
  earlier?: boolean;
  /** This device cannot make a request. */
  failure?: Error;
  /** The host asks whose browser this is. */
  asks?: boolean;
  keyFailure?: boolean;
  name: string;
  /** The account has recovery; Touch ID confirms it on a Mac. */
  recovery?: boolean;
  /** No other workspace of the account opens on this device. */
  only?: boolean;
};

function host({
  phase = 'waiting',
  workspaces = [row(ACME), row(STUDIO)],
  answer = {},
  earlier = false,
  failure,
  asks = false,
}: HostProps): E2eeWorkspaceRuntime {
  const expiresAt = Date.now() + 600_000;
  let blocked = earlier;
  let own: E2eeAutomaticPairingState = {
    id: 'story-request',
    workspaceId: ACME.workspaceId,
    workspaceName: ACME.name,
    deviceName: 'iPhone 16',
    pairingString: phase === 'waiting' ? CODE : null,
    expiresAt,
    phase,
  };
  const initial: Request = {
    lookupId: 'a1'.repeat(16),
    direction: 'requester-shows',
    pairingString: null,
    expiresAt,
    status: 'waiting',
    workspaces: earlier ? [row(STUDIO)] : [...workspaces],
  };
  let request: Request | null = initial;
  const start = async () => {
    if (failure) throw failure;
    request = initial;
    return (own = { ...own, phase: 'waiting', pairingString: CODE });
  };
  // Partial host: only what a device that wants in reads.
  return {
    ...(asks ? { requirePersonalComputer: true } : {}),
    automaticPairingState: async () => {
      if (blocked) throw refusal('pairing-elsewhere');
      if (failure) throw failure;
      return own;
    },
    subscribeAutomaticPairing: (changed: () => void) => {
      const decline = () => {
        own = { ...own, phase: 'declined', pairingString: null };
        changed();
      };
      browser.addEventListener('decline', decline);
      return () => browser.removeEventListener('decline', decline);
    },
    startAutomaticPairing: start,
    restartAutomaticPairing: () => {
      blocked = false;
      return start();
    },
    cancelAutomaticPairing: async () => {
      if (request === initial) request = null;
    },
    requestAccountPairing: async ({
      pairingString,
      expiresAt = initial.expiresAt,
    }: {
      pairingString?: string;
      expiresAt?: number;
    }) => {
      if (answer instanceof Error) throw answer;
      request = {
        ...initial,
        expiresAt,
        direction: pairingString ? 'approver-shows' : 'requester-shows',
        pairingString: pairingString ? null : NEW_CODE,
        ...(pairingString ? answer : {}),
      };
      return request;
    },
    accountPairingRequest: async () => request,
    cancelAccountPairing: async (input?: { expectedLookupId: string }) => {
      if (!input || input.expectedLookupId === request?.lookupId) request = null;
    },
  } as unknown as E2eeWorkspaceRuntime;
}

/** A device that wants in, over a synthetic host: nothing is requested or opened. */
function Device(props: HostProps) {
  const { on, keyFailure, name, recovery = true, only } = props;
  const [runtime] = useState(() => host(props));
  const leave = only ? undefined : () => {};
  const Layout = isSyntheticPhone(on) ? ForceMobileLayoutProvider : ForceDesktopLayoutProvider;
  const passkeyAvailable = on !== 'windows';
  const plan = {
    hasVault: recovery,
    replacing: false,
    methods: { hasFile: true, hasPassword: true, hasPasskey: true },
    covered: [],
    uncovered: [],
  };
  return (
    <E2eeRecoveryHostContext.Provider
      value={{
        port: syntheticRecoveryPort({ plan: async () => plan }),
      }}
    >
      <Toast.Provider manager={toastManager} timeout={0} />
      <Layout force>
        <E2eeAutomaticPairingPage
          runtime={runtime}
          workspaceId={ACME.workspaceId}
          onJoined={() => {}}
          onBack={leave}
          keyFailure={keyFailure}
          onRetryKeys={() => {}}
          onSwitchAccount={() => {}}
          lostAccess={{
            workspaceName: name,
            accountRole: 'member',
            me: { id: 'story-lin', name: 'Lin Xiao', email: 'lin@example.com' },
            recovery: {
              passkeyAvailable,
              plan,
              restore: () => new Promise<never>(() => {}),
              onRecovered: () => {},
            },
            onBackToWorkspaces: leave,
            onOpenWorkspace: () => {},
            onRemoved: () => {},
          }}
        />
      </Layout>
    </E2eeRecoveryHostContext.Provider>
  );
}

const meta = {
  title: 'Pages/EncryptedWorkspace/GetIn',
  component: Device,
  parameters: { layout: 'fullscreen' },
  args: { on: 'iphone', name: 'Acme' },
  beforeEach: ({ args }) => syntheticDevice(args.on),
} satisfies Meta<typeof Device>;
export default meta;
type Story = StoryObj<typeof meta>;
type Play = NonNullable<Story['play']>;

const body = () => within(document.body);
const press = (id: string) => async () => userEvent.click(await body().findByTestId(id));
/** From the menu that holds the less common ways on. */
const pressOther = (id: string) => async () => {
  await press('e2ee-other-ways')();
  await press(id)();
};
const steps =
  (...all: (() => Promise<unknown>)[]): Play =>
  async () => {
    for (const step of all) await step();
  };
const reaches = (step: string) => () =>
  waitFor(
    () => expect(body().getByTestId('e2ee-pairing-step')).toHaveAttribute('data-step', step),
    {
      timeout: 8000,
    }
  );
const scan = press('e2ee-scan-join');
const type =
  (code = NEW_CODE) =>
  async () => {
    await press('e2ee-scan-join-type')();
    await userEvent.click(await body().findByTestId('e2ee-scan-join-code'));
    await userEvent.paste(code);
  };
const stuck = press('e2ee-open-here-stuck');

/** A webview cannot tell Face ID from Touch ID, so it says passkey. */
export const Phone: Story = {};
/** For an account that never set up recovery. */
export const PhoneWithoutRecovery: Story = { args: { recovery: false } };
export const PhoneLongName: Story = {
  args: { name: 'International Research and Development Cooperative of Northern Provinces' },
};
/** Nothing else opens: there is no Back, and no Later behind “I can’t get to
 * any of them”. */
export const PhoneNowhereToGo: Story = { args: { only: true } };
export const PhoneNowhereToGoAway: Story = {
  args: { only: true },
  play: steps(pressOther('e2ee-lost-access-entry')),
};
/** A phone's browser that the host asks about. */
export const PhoneBrowserAsks: Story = { args: { on: 'iphone-browser', asks: true } };
export const PhoneNoCodeThere: Story = { play: steps(stuck) };
/** Carry the app’s code over to its own browser without scanning. */
export const PhoneOwnBrowser: Story = { play: steps(pressOther('e2ee-opens-in-browser')) };
export const PhoneOwnBrowserDeclined: Story = {
  play: async () => {
    await pressOther('e2ee-opens-in-browser')();
    await body().findByTestId('e2ee-auto-pair-code');
    browser.dispatchEvent(new Event('decline'));
    await reaches('declined')();
    await expect(body().queryByTestId('e2ee-scan-join')).not.toBeInTheDocument();
  },
};
export const PhoneScan: Story = { beforeEach: () => syntheticCamera(''), play: steps(scan) };
export const PhoneCameraOff: Story = { beforeEach: () => syntheticCamera(null), play: steps(scan) };
export const PhoneType: Story = { play: steps(press('e2ee-scan-join-type')) };
export const PhoneTypeMistake: Story = { play: steps(type(NEW_CODE.replace('R7H5', 'R7H6'))) };
/** The code for the Camera app. */
export const PhoneScanInstallCode: Story = {
  beforeEach: () => syntheticCamera('https://lody.ai/download'),
  play: steps(scan),
};
/** Any other QR code. */
export const PhoneScanNotLody: Story = {
  beforeEach: () => syntheticCamera('https://example.invalid/menu'),
  play: steps(scan),
};
/** An old or used code. */
export const PhoneScanUsedCode: Story = {
  args: { answer: refusal('pairing-used') },
  beforeEach: () => syntheticCamera(payload(NEW_CODE)),
  play: steps(scan),
};
/** The code may be right; only the answer did not arrive. */
export const PhoneScanNoAnswer: Story = {
  args: { answer: new TypeError('Failed to fetch') },
  beforeEach: () => syntheticCamera(payload(NEW_CODE)),
  play: steps(scan),
};
export const PhonePressAllow: Story = { play: steps(type(), reaches('allow')) };
/** For a single workspace: there is nothing to tick. */
export const PhonePressAllowOne: Story = {
  args: { answer: { workspaces: [row(ACME)] } },
  play: steps(type(), reaches('allow')),
};
export const PhoneNothingToPress: Story = {
  play: steps(type(), press('e2ee-press-allow-nothing')),
};
export const PhoneNotLetIn: Story = {
  args: { answer: { status: 'declined' } },
  play: steps(type(), reaches('declined')),
};
/** The question was there, and its time ran out. */
export const PhoneTookTooLong: Story = {
  args: { answer: { status: 'expired' } },
  play: steps(type(), reaches('expired')),
};
export const PhoneKeysOnTheWay: Story = {
  args: {
    answer: {
      workspaces: [row(ACME, 'pending', 'approved'), row(STUDIO, 'joined', 'approved')],
    },
  },
  play: steps(type(), reaches('keys')),
};
/** The keys did not come, whatever was tried. */
export const PhoneNoKeys: Story = {
  args: { keyFailure: true, workspaces: [row(ACME, 'pending', 'approved')] },
};
export const PhoneOffline: Story = {
  args: { phase: 'syncing' },
  beforeEach: () => {
    getDefaultStore().set(browserOnlineAtom, false);
    return () => getDefaultStore().set(browserOnlineAtom, true);
  },
};
export const PhoneLeftOut: Story = {
  args: {
    answer: {
      status: 'joined',
      workspaces: [row(ACME, 'pending', 'omitted'), row(STUDIO, 'joined', 'approved')],
    },
  },
  play: steps(type(), reaches('left-out')),
};
/** This Lody is too old: its store has the new one. */
export const PhoneUpdate: Story = { args: { phase: 'upgrade-required' } };
/** Another device removed this one. */
export const PhoneRemovedDevice: Story = { args: { phase: 'revoked' } };
/** The person is not in the workspace any more. */
export const PhoneRemovedPerson: Story = { args: { phase: 'removed' } };

export const Computer: Story = { args: { on: 'mac' } };
/** Windows and Linux, where the app cannot use a passkey. */
export const ComputerWindows: Story = { args: { on: 'windows' } };
export const ComputerNowhereToGo: Story = { args: { on: 'mac', only: true } };
export const ComputerLongName: Story = {
  args: {
    on: 'mac',
    name: 'International Research and Development Cooperative of Northern Provinces',
  },
};
/** The request is being prepared. */
export const ComputerPreparing: Story = { args: { on: 'mac', phase: 'preparing' } };
/** No code without a connection to Lody. */
export const ComputerNoCode: Story = {
  args: { on: 'mac', failure: new TypeError('Failed to fetch') },
};
export const ComputerBrowserAsks: Story = { args: { on: 'browser', asks: true } };
export const ComputerNothingThere: Story = { args: { on: 'mac' }, play: steps(stuck) };
export const ComputerNotLetIn: Story = { args: { on: 'mac', phase: 'declined' } };
/** The same screen as on a phone, once the other device allowed this one. */
export const ComputerKeysOnTheWay: Story = {
  args: {
    on: 'mac',
    phase: 'syncing',
    workspaces: [row(ACME, 'pending', 'approved'), row(STUDIO, 'joined', 'approved')],
  },
};
export const ComputerLeftOut: Story = {
  args: {
    on: 'mac',
    workspaces: [row(ACME, 'pending', 'omitted'), row(STUDIO, 'joined', 'approved')],
  },
};
/** This computer still asks for another workspace, which someone may be answering. */
export const ComputerEarlierRequest: Story = { args: { on: 'mac', earlier: true } };
export const ComputerEndEarlierRequest: Story = {
  args: { on: 'mac', earlier: true },
  play: async () => userEvent.click(await body().findByRole('button', { name: 'Start over' })),
};
export const ComputerUpdate: Story = { args: { on: 'mac', phase: 'upgrade-required' } };
