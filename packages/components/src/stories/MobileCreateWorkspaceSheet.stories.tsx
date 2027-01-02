import type { Meta, StoryObj } from '@storybook/react';
import { expect, fn, userEvent, waitFor, within } from 'storybook/test';
import type { ReactNode } from 'react';
import { Provider as JotaiProvider } from 'jotai';
import { useHydrateAtoms } from 'jotai/utils';
import {
  createCapabilitySet,
  createLocalPlatformProvider,
  createStaticStore,
  type CloudApi,
  type PlatformE2eeWorkspaces,
} from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';

import { userAtom } from '@/atoms';
import { developerModeEnabledAtom, e2eeWorkspaceCreationEnabledAtom } from '@/atoms/settings';
import { MobileCreateWorkspaceSheet } from '@/components/mobile/mobile-create-workspace-sheet';
import { AuthenticatedConvexContext } from '@/hooks/use-authenticated-convex';
import { StableSessionContext } from '@/hooks/useStableSession';
import type { LodyAuthClient } from '@/lib/auth';
import { cloudOperations } from '@/lib/cloud-api-operations';
import {
  clearPendingE2eeWorkspace,
  listPendingE2eeWorkspaces,
  savePendingE2eeWorkspace,
} from '@/lib/e2ee-workspace-storage';
import { AuthProvider } from '@/providers/convex-provider';

/* The real mobile create sheet in its encrypted-preview states. Every port is
   synthetic: no device key, network or real account is touched. */

const user = { id: 'synthetic-mobile-create-user', name: 'Synthetic', email: 'a@example.com' };
const local = createLocalPlatformProvider({
  session: createStaticStore({ status: 'authenticated', user }),
  workspaces: createStaticStore({ status: 'ready', workspaces: [], activeWorkspaceId: null }),
});
const cloudApiWith = (slugAvailable: boolean) =>
  ({
    useQuery: (operation) => {
      if (operation.name === cloudOperations.billing.getWorkspaceCreationAvailability.name)
        return { canCreateFree: true };
      if (operation.name === cloudOperations.auth.isWorkspaceSlugAvailable.name)
        return { available: slugAvailable };
      return undefined;
    },
    useMutation: () => async () => null,
    useAction: () => async () => null,
  }) as CloudApi;
const answers = {
  lost: async () => {
    throw new Error('synthetic lost response');
  },
  none: () => new Promise<never>(() => {}),
};
const platformWith = (slugAvailable: boolean, creation: keyof typeof answers) => ({
  ...local,
  cloudApi: cloudApiWith(slugAvailable),
  e2eeWorkspaces: { prepareCreation: answers[creation] } as unknown as PlatformE2eeWorkspaces,
  capabilities: createCapabilitySet([
    ...local.capabilities.list(),
    'cloudAccount',
    'billing',
    'multiWorkspace',
  ]),
});
const platforms = {
  free: platformWith(true, 'lost'),
  taken: platformWith(false, 'lost'),
  slow: platformWith(true, 'none'),
};
const authClient = {
  useSession: () => ({ data: null, isPending: false, error: null, refetch: async () => ({}) }),
  useListOrganizations: () => ({ data: [], isPending: false, error: null, refetch: fn() }),
  useActiveOrganization: () => ({ data: null, isPending: false, error: null, refetch: fn() }),
} as unknown as LodyAuthClient;

const signedOutSession = {
  data: null,
  rawData: null,
  bootstrapSnapshot: null,
  hasLocalToken: false,
  hasRawUser: false,
  isOptimistic: false,
  isPending: false,
  isRetrying: false,
  error: null,
  confirmedUnauthenticated: false,
  refetch: async () => undefined,
};

function Hydrate({ encryption, children }: { encryption: boolean; children: ReactNode }) {
  useHydrateAtoms([
    [userAtom, user],
    [developerModeEnabledAtom, true],
    [e2eeWorkspaceCreationEnabledAtom, encryption],
  ] as never);
  return <>{children}</>;
}

function Sheet({
  service = 'free',
  encryption = true,
}: {
  service?: keyof typeof platforms;
  encryption?: boolean;
}) {
  return (
    <JotaiProvider>
      <PlatformContext.Provider value={platforms[service]}>
        <AuthProvider authClient={authClient}>
          <StableSessionContext.Provider value={signedOutSession}>
            <AuthenticatedConvexContext.Provider
              value={{ isAuthenticated: true, isLoading: false } as never}
            >
              <Hydrate encryption={encryption}>
                <MobileCreateWorkspaceSheet open onOpenChange={fn()} onCreated={fn()} />
              </Hydrate>
            </AuthenticatedConvexContext.Provider>
          </StableSessionContext.Provider>
        </AuthProvider>
      </PlatformContext.Provider>
    </JotaiProvider>
  );
}

const clearSaved = () => {
  for (const saved of listPendingE2eeWorkspaces(localStorage, user.id))
    clearPendingE2eeWorkspace(localStorage, saved);
};

const meta = {
  title: 'Mobile/MobileCreateWorkspaceSheet',
  component: Sheet,
  parameters: { layout: 'fullscreen', viewport: { defaultViewport: 'mobile2' } },
  beforeEach: clearSaved,
} satisfies Meta<typeof Sheet>;
export default meta;
type Story = StoryObj<typeof meta>;

/** Developer preview on: the standard / encrypted choice sits below the ordinary fields. */
export const EncryptionOffered: Story = {};

/** Encrypted chosen: the same cost points and loss warning the desktop page shows. */
export const EncryptedSelected: Story = {
  play: async () => {
    const body = within(document.body);
    await userEvent.click(await body.findByTestId('mobile-create-workspace-encrypted'));
  },
};

const typeName = async () => {
  const body = within(document.body);
  const name = await waitFor(() => {
    const field = document.querySelector<HTMLInputElement>('#mobile-create-workspace-name');
    if (!field) throw new Error('The name field is not shown yet');
    return field;
  });
  await userEvent.type(name, 'Lody Design');
  return body;
};

/** A name typed: the handle that follows from it is free. */
export const ReadyToCreate: Story = { play: async () => void (await typeName()) };

/** The handle is taken, which is said under its field. */
export const HandleTaken: Story = {
  args: { service: 'taken' },
  play: async () => {
    const body = await typeName();
    await body.findByText(/./, { selector: '#mobile-create-workspace-slug-error' });
  },
};

/** The same without the encryption choice, as most people see it: the error is the last line. */
export const HandleTakenPlain: Story = {
  ...HandleTaken,
  args: { service: 'taken', encryption: false },
};

const createEncrypted = async () => {
  const body = await typeName();
  await userEvent.click(body.getByTestId('mobile-create-workspace-encrypted'));
  const create = body.getByRole('button', { name: /^Create$|^创建$/ });
  await waitFor(() => expect(create).toBeEnabled());
  await userEvent.click(create);
};

/** The service has not answered yet. */
export const Creating: Story = { args: { service: 'slow' }, play: createEncrypted };

/** The answer was lost: the reason is above the button, and the request is kept. */
export const CreationFailed: Story = { play: createEncrypted };

/** A creation that stopped partway leads the form. */
export const SavedRequest: Story = {
  beforeEach: () => {
    clearSaved();
    savePendingE2eeWorkspace(localStorage, {
      accountId: user.id,
      requestId: 'story-request',
      name: 'Studio',
      slug: 'studio',
    });
  },
};
