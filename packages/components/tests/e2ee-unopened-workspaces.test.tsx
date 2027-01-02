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
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  createLocalPlatformProvider,
  createStaticStore,
  type E2eeWorkspaceRuntime,
  type WorkspaceSummary,
} from '@lody/platform';
import type { E2eeMemberOffer, E2eeMemberRequest } from '@lody/cloud-api';
import { PlatformContext } from '@lody/platform/react';
import { runtimeAtom } from '../src/atoms/runtime';
import { E2eeFirstAnswers } from '../src/components/e2ee/e2ee-first-answers';
import { E2eeUnopenedWorkspaceNotice } from '../src/components/e2ee-unopened-workspace-notice';
import { ForceDesktopLayoutProvider, ForceMobileLayoutProvider } from '../src/hooks/use-mobile';
import { useEncryptedWorkspaceAccess } from '../src/hooks/use-encrypted-workspace-access';
import { parseMemberOffer } from '../src/lib/e2ee-member-offer';
import { setE2eeWorkspaceAccess } from '../src/lib/e2ee-workspace-access';
import { createTestI18n, withTestI18n } from './test-i18n';
import { TEST_CLOUD_PLATFORM } from './test-platform';

const encrypted = (id: string, name: string): WorkspaceSummary => ({
  id,
  name,
  slug: id,
  role: 'member',
  contentMode: 'e2ee',
  genesisHash: id.padEnd(64, '0'),
});
const personal: WorkspaceSummary = {
  id: 'personal',
  name: 'Personal',
  slug: 'personal',
  role: 'owner',
};

/** What the host answers about each workspace's identity on this device. */
type Answer = 'has' | 'none' | 'revoked' | 'busy' | Promise<'has' | 'none'>;
let answers: Record<string, Answer>;
let asked: string[];
type Retained = NonNullable<
  Awaited<ReturnType<NonNullable<E2eeWorkspaceRuntime['pendingMemberJoin']>>>
>;
/** The request this device sent to join a workspace, and what the relay says of it. */
let joins: Record<string, Retained & { relay: E2eeMemberRequest['state'] | 'silent' | 'failed' }>;
/** Holds back what the host knows of those requests. */
let joinsRead: Promise<void> | undefined;
let accounts = 0;
let account: string;
let container: HTMLDivElement;
let root: Root;
let router: ReturnType<typeof createRouter>;
const i18n = createTestI18n({ keyLabels: true, exposeValues: true });

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  localStorage.clear();
  // What one account found out must never show for another.
  account = `lin-${++accounts}`;
  answers = {};
  asked = [];
  joins = {};
  joinsRead = undefined;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
});

const failures = {
  none: "Error invoking remote method 'e2ee.readIdentity': Error: e2ee_missing-binding",
  revoked: "Error invoking remote method 'e2ee.readIdentity': Error: e2ee_device_revoked",
  busy: "Error invoking remote method 'e2ee.readIdentity': Error: e2ee_custody_unavailable",
};

function Menu() {
  const names = useEncryptedWorkspaceAccess().unopened.map(({ name }) => name);
  return <nav>{names.join(', ')}</nav>;
}

/** Opens Home anew, like a restart of the page. */
async function visit(
  workspaces: WorkspaceSummary[],
  { open, phone = false }: { open?: string; phone?: boolean } = {}
) {
  await act(async () => root.unmount());
  root = createRoot(container);
  router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory() });
  const store = createStore();
  if (open)
    store.set(runtimeAtom, { accountId: account, workspaceId: open, contentMode: 'e2ee' } as never);
  const platform = {
    ...createLocalPlatformProvider({
      session: createStaticStore({ status: 'authenticated', user: { id: account } }),
      workspaces: createStaticStore({
        status: 'ready',
        workspaces,
        activeWorkspaceId: open ?? 'personal',
      }),
    }),
    capabilities: TEST_CLOUD_PLATFORM.capabilities,
    cloudApi: {
      ...TEST_CLOUD_PLATFORM.cloudApi!,
      useQueryState: <Args, Result>(_operation: unknown, args: Args | 'skip') => {
        const relay =
          args === 'skip' ? 'silent' : joins[(args as { workspaceId: string }).workspaceId]!.relay;
        return {
          data: ['silent', 'failed'].includes(relay) ? undefined : ({ state: relay } as Result),
          error: relay === 'failed' ? new Error('not found') : null,
          retry: () => {},
        };
      },
    },
    e2eeWorkspaces: {
      runtime: {
        pendingMemberJoin: async (workspaceId: string) => {
          await joinsRead;
          return joins[workspaceId] ?? null;
        },
        readIdentity: async ({ accountId, workspaceId }: Record<string, string>) => {
          asked.push(workspaceId!);
          const answer = await answers[workspaceId!]!;
          if (accountId !== account || answer !== 'has')
            throw new Error(failures[answer === 'has' ? 'none' : answer]);
          return { workspaceId, genesisHash: 'g' };
        },
      },
    } as never,
  };
  const Layout = phone ? ForceMobileLayoutProvider : ForceDesktopLayoutProvider;
  await act(async () =>
    root.render(
      withTestI18n(
        <RouterContextProvider router={router}>
          <PlatformContext.Provider value={platform}>
            <Provider store={store}>
              <Layout force>
                <Menu />
                <E2eeFirstAnswers>
                  <E2eeUnopenedWorkspaceNotice>
                    <p id="next">next prompt</p>
                  </E2eeUnopenedWorkspaceNotice>
                </E2eeFirstAnswers>
              </Layout>
            </Provider>
          </PlatformContext.Provider>
        </RouterContextProvider>,
        i18n
      )
    )
  );
}
const menu = () => container.querySelector('nav')!.textContent;
const notice = () => container.querySelector('[data-testid="e2ee-unopened-notice"] p')?.textContent;
const nextPrompt = () => container.querySelector('#next') !== null;
const click = (name: string) =>
  act(async () =>
    container
      .querySelector<HTMLButtonElement>(`[data-testid="e2ee-unopened-notice-${name}"]`)!
      .click()
  );
const title = (workspace: string, device = 'computer') =>
  `e2ee.unopened.title.${device} ${JSON.stringify({ workspace })}`;

it('names exactly the encrypted workspaces this device was never let into, or lost', async () => {
  answers = { acme: 'none', studio: 'has', lab: 'revoked', vault: 'busy' };
  await visit([
    personal,
    encrypted('acme', 'Acme'),
    encrypted('studio', 'Studio'),
    encrypted('lab', 'Lab'),
    encrypted('vault', 'Vault'),
  ]);
  // A host that cannot answer about Vault says nothing against it.
  expect(menu()).toBe('Acme, Lab');
  expect(asked).toEqual(['acme', 'studio', 'lab', 'vault']);
});

it('never lists the open workspace, and drops one as soon as it opens here', async () => {
  answers = { acme: 'none', studio: 'none' };
  await visit([encrypted('acme', 'Acme'), encrypted('studio', 'Studio')], { open: 'acme' });
  expect(menu()).toBe('Studio');
  // The page that let this device in saw it open.
  await act(async () => setE2eeWorkspaceAccess(account, 'studio', 'open'));
  expect(menu()).toBe('');
  expect(nextPrompt()).toBe(true);
  // Lost again: the workspace turned this device away.
  await act(async () => setE2eeWorkspaceAccess(account, 'studio', 'refused'));
  expect(menu()).toBe('Studio');
});

it('asks again when the window comes back, where another window may have been let in', async () => {
  answers = { acme: 'none', studio: 'has' };
  await visit([personal, encrypted('acme', 'Acme'), encrypted('studio', 'Studio')]);
  expect(menu()).toBe('Acme');
  answers.acme = 'has';
  asked = [];
  await act(async () => window.dispatchEvent(new Event('focus')));
  expect(menu()).toBe('');
  // What opened once needs no question again.
  expect(asked).toEqual(['acme']);
});

it('shows one workspace at a time, and keeps a hidden one hidden on this device', async () => {
  answers = { acme: 'none', studio: 'none' };
  const workspaces = [personal, encrypted('acme', 'Acme'), encrypted('studio', 'Studio')];
  await visit(workspaces, { phone: true });
  expect(notice()).toBe(title('Acme', 'phone'));
  await click('hide');
  expect(notice()).toBe(title('Studio', 'phone'));
  await visit(workspaces);
  expect(notice()).toBe(title('Studio'));
  expect(nextPrompt()).toBe(false);
  await click('hide');
  expect(nextPrompt()).toBe(true);
  // The menus still say it: only the reminder is gone.
  expect(menu()).toBe('Acme, Studio');
});

it('holds the next prompt back until every first answer is there, so nothing is replaced', async () => {
  const late = Promise.withResolvers<'none'>();
  answers = { studio: 'has', acme: late.promise };
  await visit([personal, encrypted('studio', 'Studio'), encrypted('acme', 'Acme')]);
  expect(notice()).toBeUndefined();
  expect(nextPrompt()).toBe(false);
  await act(async () => late.resolve('none'));
  expect(notice()).toBe(title('Acme'));
});

it('goes on to the next prompt where the host could not say', async () => {
  answers = { acme: 'busy' };
  await visit([personal, encrypted('acme', 'Acme')]);
  expect(nextPrompt()).toBe(true);
});

it('leads to the way into the workspace', async () => {
  answers = { acme: 'none' };
  await visit([personal, encrypted('acme', 'Acme')]);
  await click('open');
  expect(router.state.location.pathname).toBe('/workspace/e2ee/acme');
});

const invitation = (workspaceId: string): E2eeMemberOffer => ({
  version: 2,
  workspaceId,
  genesisHash: '11'.repeat(32),
  endorser: '22'.repeat(32),
  token: '33'.repeat(32),
  mode: 'link',
  expiresAt: 2000,
  checkpointPosition: 258,
  checkpointHash: '44'.repeat(32),
});

it('leads whoever was allowed after leaving the invitation back to it, not to another device', async () => {
  answers = { acme: 'none' };
  joins = { acme: { offer: invitation('acme'), requestId: 'r1', relay: 'committed' } };
  await visit([personal, encrypted('acme', 'Acme')]);
  expect(notice()).toBe('e2ee.team.ready {"workspace":"Acme"}');
  await click('open');
  const { pathname, hash } = router.state.location;
  expect(pathname).toBe(`/join/${'33'.repeat(32)}`);
  // The page reads the invitation it was asked with from its address.
  expect(parseMemberOffer(new URLSearchParams(hash).get('e2ee')!)).toEqual(invitation('acme'));
});

it.each([
  // The account got in through another device or invitation, so that device has to help here.
  ['still waits', { relay: 'pending' }],
  ['was turned down', { relay: 'rejected' }],
  ['is unknown to the relay', { relay: 'failed' }],
  ['never left this device', { relay: 'committed', submitted: false }],
  ['was finished here before', { relay: 'committed', joined: true }],
] as const)('asks for another device where the request %s', async (_label, state) => {
  answers = { acme: 'none' };
  joins = { acme: { offer: invitation('acme'), requestId: 'r1', ...state } };
  await visit([personal, encrypted('acme', 'Acme')]);
  expect(notice()).toBe(title('Acme'));
  await click('open');
  expect(router.state.location.pathname).toBe('/workspace/e2ee/acme');
});

it('never blanks Home for an invitation that is read after the first 5 seconds', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const access = Promise.withResolvers<'none'>();
  const requests = Promise.withResolvers<void>();
  answers = { acme: access.promise };
  joins = { acme: { offer: invitation('acme'), requestId: 'r1', relay: 'committed' } };
  joinsRead = requests.promise;
  await visit([personal, encrypted('acme', 'Acme')]);
  expect(nextPrompt()).toBe(false);
  await act(async () => vi.advanceTimersByTime(5_000));
  expect(nextPrompt()).toBe(true);
  await act(async () => access.resolve('none'));
  expect(notice()).toBe(title('Acme'));
  // The late answer still counts.
  await act(async () => requests.resolve());
  expect(notice()).toContain('e2ee.team.ready');
});
