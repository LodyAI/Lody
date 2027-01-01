import type { Meta, StoryObj } from '@storybook/react';
import { fn, userEvent, within } from 'storybook/test';
import { useState } from 'react';
import { createStore, Provider as JotaiProvider } from 'jotai';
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
import { E2eeRecoveryHostContext } from '@/components/settings/e2ee/recovery-port';
import { AuthenticatedConvexContext } from '@/hooks/use-authenticated-convex';
import { ForceMobileLayoutProvider } from '@/hooks/use-mobile';
import { StableSessionContext } from '@/hooks/useStableSession';
import type { LodyAuthClient } from '@/lib/auth';
import { cloudOperations } from '@/lib/cloud-api-operations';
import { clearPendingE2eeWorkspace, listPendingE2eeWorkspaces } from '@/lib/e2ee-workspace-storage';
import { AuthProvider } from '@/providers/convex-provider';
import { syntheticDevice } from './synthetic-device';
import { syntheticRecoveryPort } from './synthetic-recovery-port';

/* The real mobile create sheet. Every port is synthetic: no device key, network or real
   account is touched. */

const WORKSPACE = 'story-acme';
const HASH = 'bb'.repeat(32);
const user = { id: 'synthetic-mobile-create-user', name: 'Lin', email: 'lin@example.com' };
const local = createLocalPlatformProvider({
  session: createStaticStore({ status: 'authenticated', user }),
  workspaces: createStaticStore({ status: 'ready', workspaces: [], activeWorkspaceId: null }),
});
const authClient = {
  useSession: () => ({ data: null, isPending: false, error: null, refetch: async () => ({}) }),
  useListOrganizations: () => ({ data: [], isPending: false, error: null, refetch: fn() }),
  useActiveOrganization: () => ({ data: null, isPending: false, error: null, refetch: fn() }),
} as unknown as LodyAuthClient;
const e2eeWorkspaces = {
  prepareCreation: async (request: object) => ({
    ...request,
    genesisRecordHex: 'aa',
    genesisHashHex: HASH,
  }),
  create: async ({ name, slug }: { name: string; slug: string }) => ({
    workspaceId: WORKSPACE,
    name,
    slug,
    contentMode: 'e2ee',
    contentModeVersion: 1,
    genesisHash: HASH,
    cryptoOrgId: HASH,
    activation: 'control-only',
  }),
} as unknown as PlatformE2eeWorkspaces;
const recovery = {
  port: syntheticRecoveryPort({
    plan: async () => ({
      hasVault: false,
      replacing: false,
      covered: [{ id: WORKSPACE, name: 'Acme', status: { kind: 'notSet' } }],
      uncovered: [],
    }),
  }),
};

function Sheet({
  createsEncrypted = true,
  canCreateFree = true,
}: {
  createsEncrypted?: boolean;
  canCreateFree?: boolean;
}) {
  const [store] = useState(() => {
    const created = createStore();
    created.set(userAtom, user as never);
    created.set(developerModeEnabledAtom, true);
    created.set(e2eeWorkspaceCreationEnabledAtom, true);
    return created;
  });
  const [platform] = useState(() => ({
    ...local,
    cloudApi: {
      useQuery: (operation) =>
        operation.name === cloudOperations.billing.getWorkspaceCreationAvailability.name
          ? { canCreateFree }
          : operation.name === cloudOperations.auth.isWorkspaceSlugAvailable.name
            ? { available: true }
            : undefined,
      useMutation: () => async () => null,
      useAction: () => async () => null,
    } as CloudApi,
    ...(createsEncrypted && { e2eeWorkspaces }),
    capabilities: createCapabilitySet([...local.capabilities.list(), 'multiWorkspace', 'billing']),
  }));
  return (
    <JotaiProvider store={store}>
      <PlatformContext.Provider value={platform}>
        <AuthProvider authClient={authClient}>
          <StableSessionContext.Provider
            value={{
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
            }}
          >
            <AuthenticatedConvexContext.Provider
              value={{ isAuthenticated: true, isLoading: false } as never}
            >
              <E2eeRecoveryHostContext.Provider value={recovery}>
                <ForceMobileLayoutProvider force>
                  <MobileCreateWorkspaceSheet open onOpenChange={fn()} onCreated={fn()} />
                </ForceMobileLayoutProvider>
              </E2eeRecoveryHostContext.Provider>
            </AuthenticatedConvexContext.Provider>
          </StableSessionContext.Provider>
        </AuthProvider>
      </PlatformContext.Provider>
    </JotaiProvider>
  );
}

const meta = {
  title: 'Mobile/MobileCreateWorkspaceSheet',
  component: Sheet,
  parameters: { layout: 'fullscreen', viewport: { defaultViewport: 'mobile2' } },
  beforeEach: () => {
    for (const saved of listPendingE2eeWorkspaces(localStorage, user.id))
      clearPendingE2eeWorkspace(localStorage, saved);
    return syntheticDevice('iphone-browser');
  },
} satisfies Meta<typeof Sheet>;
export default meta;
type Story = StoryObj<typeof meta>;

export const EncryptionOffered: Story = {};

export const EncryptedSelected: Story = {
  play: async () => {
    const body = within(document.body);
    await userEvent.type(await body.findByLabelText('Workspace name'), 'Acme');
    await userEvent.click(await body.findByTestId('mobile-create-workspace-encrypted'));
    await body.findByText('Available');
  },
};

export const RecoveryAfterCreating: Story = {
  play: async (context) => {
    await EncryptedSelected.play?.(context);
    await userEvent.click(
      await within(document.body).findByRole('button', { name: 'Create Acme' })
    );
  },
};

/** A browser on a phone, which cannot create an encrypted workspace. */
export const EncryptionElsewhere: Story = { args: { createsEncrypted: false } };

export const LimitReached: Story = { args: { canCreateFree: false } };
