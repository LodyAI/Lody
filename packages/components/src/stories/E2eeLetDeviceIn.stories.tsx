import type { Meta, StoryObj } from '@storybook/react';
import { createStore, Provider } from 'jotai';
import { useState } from 'react';
import { expect, userEvent, waitFor, within } from 'storybook/test';
import type {
  E2eeAccountPairingPreview,
  E2eeAutomaticPairingReview,
  E2eeManagementState,
  E2eeWorkspaceRuntime,
} from '@lody/platform';
import { Toast } from '@lody/ui';
import { Button } from '@lody/ui/button';
import { runtimeAtom } from '@/atoms/runtime';
import { E2eeDeviceRequestNotice } from '@/components/e2ee-device-request-notice';
import { E2eeAutomaticPairingInbox } from '@/components/pages/e2ee-automatic-pairing-inbox';
import { useE2eeDeviceRequests } from '@/components/pages/e2ee-device-requests';
import { E2eeDeviceRequestsButton } from '@/components/pages/e2ee-device-requests-button';
import { E2eeAddDeviceCard } from '@/components/pages/e2ee-add-device-card';
import { ForceDesktopLayoutProvider, ForceMobileLayoutProvider } from '@/hooks/use-mobile';
import { toastManager } from '@/lib/toast';
import { syntheticCamera } from './synthetic-camera';

/** Synthetic one-time code (packages/e2ee-core/test/pairing-vector.json), never a secret. */
const CODE = '50M6-HA79-55MT-KTHA-DANE-PAVB-NF38';
const ACME = { workspaceId: 'story-acme', name: 'Acme' };
const STUDIO = { workspaceId: 'story-studio', name: 'Studio' };
const ACCOUNT = 'story-lin';
const refusal = (code: string) => Object.assign(new Error(`e2ee_${code}`), { code });

type HostProps = {
  /** Where the person is: phones scan, computers show codes, and scan or take typed ones. */
  on: 'computer' | 'phone';
  /** A new device that announced itself. */
  asks?: 'phone' | 'computer';
  /** A second one, a computer. */
  asksToo?: boolean;
  deviceName?: string;
  /** A phone answers the code this device shows. */
  scanned?: boolean;
  /** A phone of this account already opens the workspace. */
  knowsPhone?: boolean;
  workspaces?: readonly { workspaceId: string; name: string }[];
  unavailable?: number;
  place?: string | null;
  /** What becomes of Allow. */
  allow?: 'in' | 'partly' | 'slow' | 'offline' | 'over';
  /** Whether a request uses the entered code. */
  code?: 'right' | 'unknown';
  /** This device cannot make a code to show. */
  offline?: boolean;
};

function host({
  asks,
  asksToo = false,
  deviceName = asks === 'phone' ? 'iPhone 16' : 'MacBook Air',
  scanned = false,
  workspaces = [ACME, STUDIO],
  unavailable = 0,
  place = 'Shanghai',
  allow = 'in',
  code = 'right',
  knowsPhone = false,
  offline = false,
}: HostProps): E2eeWorkspaceRuntime {
  const expiresAt = Date.now() + 600_000;
  const preview: E2eeAccountPairingPreview = {
    requestId: 'story-request',
    deviceName,
    approximateLocation: place,
    requestedAt: Date.now(),
    expiresAt,
    workspaces: [...workspaces],
    unavailable: Array.from({ length: unavailable }, (_, index) => ({
      workspaceId: `story-other-${index}`,
      name: `story-other-${index}`,
    })),
  };
  const announced = (id: string, kind: 'phone' | 'computer'): E2eeAutomaticPairingReview => ({
    id,
    workspaceId: ACME.workspaceId,
    workspaceName: ACME.name,
    // Before its code is checked only the kind of device is known.
    deviceName: kind === 'phone' ? 'Lody iOS' : 'Lody desktop',
    expiresAt,
    phase: 'waiting',
  });
  let row = asks ? announced('story-announced', asks) : null;
  const others = asksToo ? [announced('story-second', 'computer')] : [];
  const approve = async (ids: readonly string[]) => {
    if (allow === 'slow') return new Promise<never>(() => {});
    if (allow === 'offline') throw new TypeError('Failed to fetch');
    if (allow === 'over') throw refusal('pairing-expired');
    return {
      workspaces: ids.map((workspaceId, index) => ({
        workspaceId,
        outcome:
          allow === 'partly' && index > 0 ? ('not-admitted' as const) : ('admitted' as const),
      })),
    };
  };
  const devices: E2eeManagementState['devices'] = [
    { self: true, key: 'a', deviceId: '1a'.repeat(32) },
    { self: false, key: 'b', deviceId: '2b'.repeat(32) },
  ]
    .slice(0, knowsPhone ? 2 : 1)
    .map((device) => ({
      ...device,
      kind: 'personal',
      cryptoUserId: ACCOUNT,
      machineId: null,
      mayRevoke: true,
    }));
  // Partial host: only what letting a device in reads.
  return {
    managementState: async () => ({ devices }),
    accountPairingCode: async () => {
      if (offline) throw new TypeError('Failed to fetch');
      return { pairingString: CODE, expiresAt: Date.now() + 600_000 };
    },
    inspectAccountPairing: async () => {
      // Its request replaces the phone's announcement.
      if (scanned) row = null;
      return scanned || (code === 'right' && !asks) ? preview : null;
    },
    approveAccountPairing: async (input: { workspaceIds: string[] }) => approve(input.workspaceIds),
    declineAccountPairing: async () => {},
    pendingAutomaticPairing: async () => [...(row ? [row] : []), ...others],
    verifyAutomaticPairingCode: async () => {
      if (code === 'unknown' || !row) throw refusal('pairing-code-mismatch');
      row = {
        ...row,
        deviceName,
        requestId: preview.requestId,
        requestedAt: preview.requestedAt,
        approximateLocation: place,
        workspaces: preview.workspaces,
        unavailable: preview.unavailable,
      };
      return row;
    },
    approveAutomaticPairing: async (_id: string, ids: readonly string[] = []) => {
      const result = await approve(ids);
      if (allow === 'in' || allow === 'partly') row = null;
      return result;
    },
    declineAutomaticPairing: async () => {
      row = null;
    },
  } as unknown as E2eeWorkspaceRuntime;
}

function Page() {
  const requests = useE2eeDeviceRequests();
  return (
    <div style={{ display: 'grid', gap: 16, maxWidth: 720, margin: '0 auto', padding: 16 }}>
      <E2eeDeviceRequestsButton />
      <E2eeDeviceRequestNotice>
        <p>The next Home card</p>
      </E2eeDeviceRequestNotice>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        {(['addPhone', 'addComputer', 'moveToApp'] as const).map(
          (start) =>
            requests?.[start] && (
              <Button key={start} data-testid={`story-${start}`} onClick={requests[start]}>
                {start}
              </Button>
            )
        )}
      </div>
      <E2eeAddDeviceCard />
    </div>
  );
}

/** The device already in use, over a synthetic host: nothing is paired or signed. */
function LetDeviceIn(props: HostProps) {
  const [runtime] = useState(() => host(props));
  const [store] = useState(() => {
    const created = createStore();
    // Partial runtime: the open workspace, and the notes its devices left.
    created.set(runtimeAtom, {
      accountId: ACCOUNT,
      workspaceId: ACME.workspaceId,
      contentMode: 'e2ee',
      repo: {
        openFlockDoc: async () => ({
          flock: {
            scan: () => [
              { key: ['self', '2b'.repeat(32)], value: { v: 1, label: 'iPhone 14 · iOS 26.1' } },
            ],
            subscribe: () => () => {},
          },
          joinRoom: () => new Promise(() => {}),
        }),
      },
    } as never);
    return created;
  });
  const Layout = props.on === 'phone' ? ForceMobileLayoutProvider : ForceDesktopLayoutProvider;
  return (
    <Provider store={store}>
      <Toast.Provider manager={toastManager} />
      <Layout force>
        <E2eeAutomaticPairingInbox runtime={runtime} email="lin@example.com" opens={[ACME, STUDIO]}>
          <Page />
        </E2eeAutomaticPairingInbox>
      </Layout>
    </Provider>
  );
}

const meta = {
  title: 'Pages/EncryptedWorkspace/LetDeviceIn',
  component: LetDeviceIn,
  parameters: { layout: 'fullscreen' },
  args: { on: 'computer' },
} satisfies Meta<typeof LetDeviceIn>;
export default meta;
type Story = StoryObj<typeof meta>;
type Play = NonNullable<Story['play']>;

const body = () => within(document.body);
const click = (id: string) => async () => userEvent.click(await body().findByTestId(id));
/** Pastes the synthetic code, which moves on by itself. */
const enterCode = async () => {
  const field = await body().findByTestId('e2ee-approval-code');
  await userEvent.click(field);
  await userEvent.paste(CODE);
};
const steps =
  (...all: (() => Promise<unknown>)[]): Play =>
  async () => {
    for (const step of all) await step();
  };
const allow = click('e2ee-approval-authorize');
const allowScanned = async () =>
  userEvent.click(await body().findByTestId('e2ee-add-phone-allow', {}, { timeout: 6000 }));
/** The person puts the question off; it waits on Home. */
const close = async () => {
  await userEvent.click(await body().findByRole('button', { name: 'Close' }));
  await waitFor(() => expect(document.querySelector('[data-lody-dialog-content]')).toBeNull());
};

/** A phone signed in, so the code for it is there. */
export const PhoneAsks: Story = { args: { asks: 'phone' } };
/** The phone scanned the code (after about three seconds). */
export const AllowPhone: Story = {
  args: { asks: 'phone', scanned: true },
  play: async () => {
    await body().findByTestId('e2ee-add-phone-allow', {}, { timeout: 6000 });
  },
};
/** The keys are on their way. */
export const SendingKeys: Story = {
  args: { asks: 'phone', scanned: true, allow: 'slow' },
  play: steps(allowScanned),
};
/** It closed by itself. */
export const PhoneIsIn: Story = {
  args: { asks: 'phone', scanned: true },
  play: steps(allowScanned),
};
/** Allow worked for one workspace only. */
export const PhonePartlyIn: Story = {
  args: { asks: 'phone', scanned: true, allow: 'partly' },
  play: steps(allowScanned),
};
export const ItWasNotMe: Story = {
  args: { asks: 'phone' },
  play: steps(click('e2ee-approval-not-mine')),
};
/** No phone is known yet. */
export const AddFirstPhone: Story = { play: steps(click('story-addPhone')) };
/** A phone already opens the workspace. No phone scans the code here. */
export const AddAnotherPhone: Story = {
  args: { knowsPhone: true, code: 'unknown' },
  play: steps(click('story-addPhone')),
};
/** The phone shows a code of its own, as the app in the store does. */
export const TypePhoneCode: Story = {
  args: { knowsPhone: true },
  play: steps(click('story-addPhone'), click('e2ee-other-ways'), click('e2ee-approval-type-code')),
};
/** Without a connection there is no code; the next try is one press away. */
export const NoCode: Story = {
  args: { knowsPhone: true, offline: true },
  play: steps(click('story-addPhone')),
};
/** The question was closed. */
export const PhoneWaits: Story = { args: { asks: 'phone' }, play: steps(close) };
/** The same once the request was checked, so it has a name. */
export const CheckedPhoneWaits: Story = {
  args: { asks: 'phone', scanned: true },
  play: async () => {
    await body().findByTestId('e2ee-add-phone-allow', {}, { timeout: 6000 });
    await close();
  },
};

/** Both questions were closed: the list behind “Device requests”. */
export const SeveralWait: Story = {
  args: { asks: 'phone', asksToo: true },
  play: async () => {
    await close();
    await body().findByTestId('e2ee-approval-code', {}, { timeout: 6000 });
    await close();
    await userEvent.click(await body().findByRole('button', { name: /Device requests/ }));
  },
};

/** On a computer the code is typed or pasted. */
export const ComputerAsks: Story = { args: { asks: 'computer' } };
/** A camera is there, so scanning comes first, as on a phone. */
export const ComputerAsksWithCamera: Story = {
  args: { asks: 'computer' },
  beforeEach: () => syntheticCamera(''),
};
/** The other computer's screen is held up to this one's camera. */
export const ComputerScan: Story = {
  args: { asks: 'computer' },
  beforeEach: () => syntheticCamera(''),
  play: steps(click('e2ee-approval-scan-start')),
};
export const ComputerScanNotLody: Story = {
  args: { asks: 'computer' },
  beforeEach: () => syntheticCamera('https://example.invalid/menu'),
  play: steps(click('e2ee-approval-scan-start')),
};
/** The camera read the code: the same question as after typing it. */
export const ComputerScanned: Story = {
  args: { asks: 'computer' },
  beforeEach: () => syntheticCamera(`lody://pair/${CODE.replaceAll('-', '')}`),
  play: steps(click('e2ee-approval-scan-start')),
};
export const ComputerCameraOff: Story = {
  args: { asks: 'computer' },
  beforeEach: () => syntheticCamera(null),
  play: steps(click('e2ee-approval-scan-start')),
};
/** No request uses the code any more. */
export const ComputerCodeUnknown: Story = {
  args: { asks: 'computer', code: 'unknown' },
  play: steps(enterCode),
};
/** The workspace it was opened for is always included. */
export const AllowComputer: Story = { args: { asks: 'computer' }, play: steps(enterCode) };
/** One workspace, no place, and two more this device cannot open. */
export const AllowComputerOneWorkspace: Story = {
  args: { asks: 'computer', workspaces: [ACME], unavailable: 2, place: null },
  play: steps(enterCode),
};
/** A name longer than the button that says it. */
export const AllowComputerLongWorkspace: Story = {
  args: {
    asks: 'computer',
    workspaces: [
      { ...ACME, name: 'Research archive of the Donaudampfschifffahrtsgesellschaft in Vienna' },
    ],
  },
  play: steps(enterCode),
};
/** The connection failed at Allow: only the same choice can be tried again. */
export const ComputerNotIn: Story = {
  args: { asks: 'computer', allow: 'offline' },
  play: steps(enterCode, allow),
};
/** The request ended before Allow. */
export const RequestOver: Story = {
  args: { asks: 'computer', allow: 'over' },
  play: steps(enterCode, allow),
};
export const ComputerIsIn: Story = { args: { asks: 'computer' }, play: steps(enterCode, allow) };
export const AddComputer: Story = { play: steps(click('story-addComputer')) };
export const AddComputerWithCamera: Story = {
  beforeEach: () => syntheticCamera(''),
  play: steps(click('story-addComputer')),
};
export const MoveToApp: Story = { play: steps(click('story-moveToApp')) };
export const ComputerWaits: Story = { args: { asks: 'computer' }, play: steps(close) };

/** A phone starts with the camera. */
export const OnPhoneComputerAsks: Story = { args: { on: 'phone', asks: 'computer' } };
/** The camera is on. */
export const OnPhoneScan: Story = {
  args: { on: 'phone', asks: 'computer' },
  beforeEach: () => syntheticCamera(''),
  play: steps(click('e2ee-approval-scan-start')),
};
/** Another QR code. The camera stays on for the right one. */
export const OnPhoneScanNotLody: Story = {
  args: { on: 'phone', asks: 'computer' },
  beforeEach: () => syntheticCamera('https://example.invalid/menu'),
  play: steps(click('e2ee-approval-scan-start')),
};
/** An old or used code. */
export const OnPhoneScanOldCode: Story = {
  args: { on: 'phone', asks: 'computer', code: 'unknown' },
  beforeEach: () => syntheticCamera(`lody://pair/${CODE.replaceAll('-', '')}`),
  play: steps(click('e2ee-approval-scan-start')),
};
/** The camera is off for Lody. */
export const OnPhoneCameraOff: Story = {
  args: { on: 'phone', asks: 'computer' },
  beforeEach: () => syntheticCamera(null),
  play: steps(click('e2ee-approval-scan-start')),
};
export const OnPhoneAllowComputer: Story = {
  args: { on: 'phone', asks: 'computer' },
  play: steps(click('e2ee-approval-type'), enterCode),
};
/** Long names and more workspaces than fit: only the list scrolls. */
export const OnPhoneLongNames: Story = {
  args: {
    on: 'phone',
    asks: 'computer',
    deviceName: 'The MacBook Pro Lin borrowed from the Shanghai office until the end of March',
    place: 'Pudong New Area, Shanghai',
    workspaces: [ACME, STUDIO].concat(
      Array.from({ length: 12 }, (_, index) => ({
        workspaceId: `story-long-${index}`,
        name: `Research archive ${index + 1} of the Donaudampfschifffahrtsgesellschaft`,
      }))
    ),
  },
  play: steps(click('e2ee-approval-type'), enterCode),
};
/** A phone browser can pair with its own app or show another phone a QR code. */
export const OnPhonePhoneAsks: Story = { args: { on: 'phone', asks: 'phone' } };
export const OnPhoneAddPhone: Story = {
  args: { on: 'phone', knowsPhone: true, code: 'unknown' },
  play: steps(click('story-addPhone')),
};
export const OnPhoneAddComputer: Story = {
  args: { on: 'phone' },
  play: steps(click('story-addComputer')),
};
export const OnPhoneMoveToApp: Story = {
  args: { on: 'phone' },
  play: steps(click('story-moveToApp')),
};
/** The person selects this phone’s app instead of scanning with another phone. */
export const OnPhonePasteFromApp: Story = {
  args: { on: 'phone', asks: 'phone' },
  play: steps(click('e2ee-paste-from-app')),
};
export const OnPhoneAllowApp: Story = {
  args: { on: 'phone', deviceName: 'iPhone 16' },
  play: steps(click('story-moveToApp'), enterCode),
};
export const OnPhoneBackToApp: Story = {
  args: { on: 'phone', deviceName: 'iPhone 16' },
  play: steps(click('story-moveToApp'), enterCode, allow),
};
export const OnPhoneComputerWaits: Story = {
  args: { on: 'phone', asks: 'computer' },
  play: steps(close),
};
