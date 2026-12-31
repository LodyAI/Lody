// @vitest-environment jsdom
vi.mock('@/lib/desktop-window', () => ({ desktopWindowId: () => '' }));
// The security-code card links to public docs; the route never opens it here.
vi.mock('@/lib/native-browser', () => ({ openExternalUrl: async () => true }));
import { readE2eeSetup } from '../src/lib/e2ee-setup-state';
import { unexpectedE2eeWorkspaceOperation } from './fixtures/e2ee-workspaces';
import { keyPackage } from './fixtures/member-key-package';
import { approverHost, CODE, NOW, shownPairingCode } from './e2ee-account-pairing-test-helpers';
import { ForceDesktopLayoutProvider } from '../src/hooks/use-mobile';
import {
  AuthenticatedConvexContext,
  type AuthenticatedConvexContextValue,
} from '../src/hooks/use-authenticated-convex';
import { ConvexError } from 'convex/values';
import { act, createElement, Fragment, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { ledgerVector as vector, roleChangeRecords } from './e2ee-ledger-vector';
import {
  Bytes,
  RECORD_SIGNATURE_CONTEXT,
  encodeCbor,
  exportVerifiedState,
  hashRecordBytes,
  verifyLedger,
} from '@lody/e2ee-core/protocol';
import { testDevice } from '../../e2ee-core/test/ledger-devices';
import type {
  PlatformE2eeWorkspaces,
  E2eeRuntimeLedgerView,
  WorkspacesState,
} from '@lody/platform';
import { PersonalHostError } from '@lody/e2ee-client';
import { makeAutomaticPairingRuntime } from '@lody/e2ee-client/automatic-pairing';
import { Effect, Result } from 'effect';
import type { Atom } from 'jotai';
import type {
  E2eeMemberOffer,
  E2eeMemberRequest,
  E2eeWorkspaceLedgerHead,
  E2eeWorkspaceHistoryPage,
} from '@lody/cloud-api';
const fixture = vi.hoisted(() => ({
  port: undefined as PlatformE2eeWorkspaces | undefined,
  session: { status: 'authenticated', user: { id: 'account', name: 'A', email: 'a@example.test' } },
  clear: () => {},
  workspaceId: 'workspace-native',
  cachedUser: null as { id: string } | null,
  showTools: false,
  realTeam: false,
  workspaces: { status: 'loading' } as WorkspacesState,
  navigation: [] as unknown[],
  /** What the relay says of the request this device sent with an invitation. */
  joinState: undefined as E2eeMemberRequest['state'] | undefined,
  management: undefined as
    | {
        setRole: (membershipId: string, role: 'admin' | 'member') => Promise<void>;
        remove: (membershipId: string) => Promise<void>;
      }
    | undefined,
}));
vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (options: unknown) => ({
    options,
    useParams: () => ({ workspaceId: fixture.workspaceId }),
  }),
  useNavigate: () => (target: unknown) => {
    fixture.navigation.push(target);
  },
  Navigate: (target: unknown) => {
    fixture.navigation.push(target);
    return null;
  },
}));
vi.mock('@lody/platform/react', () => ({
  usePlatform: () => ({ e2eeWorkspaces: fixture.port }),
  usePlatformSession: () => fixture.session,
  usePlatformWorkspaces: () => fixture.workspaces,
  useCloudQueryState: (_operation: unknown, args: unknown) => ({
    data: args !== 'skip' && fixture.joinState ? { state: fixture.joinState } : undefined,
    error: null,
  }),
}));
vi.mock('jotai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('jotai')>();
  return {
    ...actual,
    useSetAtom: () => fixture.clear,
    // The mocked atoms below are strings.
    useAtomValue: (atom: string | Atom<unknown>) =>
      typeof atom === 'string' ? fixture.cachedUser : actual.useAtomValue(atom),
  };
});
vi.mock('react-i18next', () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t }) };
});
vi.mock('@/atoms', () => ({
  setWorkspaceContextAtom: 'workspace',
  userAtom: 'user',
  currentWorkspaceSlugAtom: 'slug',
}));
vi.mock('@/atoms/runtime', () => ({ activeWorkspaceRuntimeAtom: 'runtime' }));
// The way from an allowed device to its settings needs a router and every settings atom.
vi.mock('@/hooks/use-open-settings', () => ({
  useOpenSettings: () => ({ openSettings: () => {} }),
}));
vi.mock('@/components/pages/e2ee-workspace-control-page', () => ({
  E2eeWorkspaceControlPage: ({
    history,
    failure,
    memberProfiles,
    children,
    notices,
    onOpen,
    openDisabled,
    onBack,
    memberManagement,
  }: {
    history: {
      view: {
        length: number;
        inspectState: () => { members: ReadonlyMap<string, { role: string }> };
      };
      upgradeRequiredAt?: number;
    } | null;
    memberManagement?: typeof fixture.management;
    failure?: unknown;
    memberProfiles?: ReadonlyMap<string, { name: string }>;
    children?: ReactNode;
    notices?: ReactNode;
    onOpen?: () => void;
    openDisabled?: boolean;
    onBack: () => void;
  }) => {
    fixture.management = memberManagement;
    return createElement(
      Fragment,
      null,
      notices,
      createElement(
        'p',
        { 'data-control-state': true, 'data-failure': (failure as { kind?: string })?.kind },
        (failure as { kind?: string } | undefined)?.kind === 'approval-required'
          ? 'approval-required'
          : failure
            ? 'failed'
            : history?.upgradeRequiredAt !== undefined
              ? 'upgrade'
              : (history?.view.length ?? 'loading'),
        ...[...(memberProfiles?.values() ?? [])].map((profile) => ` ${profile.name}`)
      ),
      createElement('p', {
        'data-member-roles': [...(history?.view.inspectState().members.values() ?? [])]
          .map((member) => member.role)
          .join(','),
      }),
      children,
      onOpen && !openDisabled
        ? createElement('button', { 'data-open-workspace': true, onClick: onOpen }, 'open')
        : onOpen
          ? createElement('button', {
              'data-open-workspace': true,
              disabled: true,
              'aria-label': 'open-disabled',
            })
          : null,
      createElement('button', { 'data-back': true, 'aria-label': 'back', onClick: onBack })
    );
  },
}));
vi.mock('@/components/settings/e2ee-team-settings', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../src/components/settings/e2ee-team-settings')>();
  return {
    E2eeTeamSettingsHost: (props: Parameters<typeof actual.E2eeTeamSettingsHost>[0]) =>
      fixture.realTeam ? createElement(actual.E2eeTeamSettingsHost, props) : null,
  };
});
vi.mock('@/components/pages/e2ee-ledger-audit', () => ({
  E2eeLedgerAudit: ({ workspaceId }: { workspaceId: string }) =>
    fixture.showTools ? createElement('aside', { 'data-audit': workspaceId }) : null,
}));
import {
  readE2eeGenesisPin,
  saveE2eeGenesisPin,
  readObservedLedgerTip,
  retainObservedLedgerTip,
} from '../src/lib/e2ee-workspace-storage';
import { hostLedgerHistory } from '../src/lib/e2ee-ledger-history';
import { Route } from '../src/routes/workspace/e2ee/$workspaceId';
import { E2eeAutomaticPairingInbox } from '../src/components/pages/e2ee-device-approval';
import { E2eeWorkspaceConsole } from '../src/components/pages/e2ee-workspace-console';
import { writePreferredWorkspaceSlug } from '../src/lib/workspace';
import { useE2eeAccountId } from '../src/lib/e2ee-account';
import { memberJoinPath } from '../src/lib/e2ee-member-offer';
import { e2eeAccessLoss } from '../src/lib/e2ee-member-removal';
import { createCloudE2eeWorkspaces } from '../src/providers/cloud-e2ee-workspaces';
// The portable host's own strict page capture: what a Web or mobile runtime accepts.
import { capturePage } from '../../e2ee-client/src/runtime-input';
(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const workspaceId = 'workspace-native';
// A synthetic v2 genesis: the creator's key bundle and composite control signature.
const bytes = (() => {
  const fill = (size: number, value: number) => new Uint8Array(size).fill(value);
  const owner = testDevice(1);
  const body = [
    2,
    1,
    [
      owner.bundle.controlPublicKey,
      owner.bundle.signingPublicKey,
      owner.bundle.encryptionPublicKey,
      owner.bundle.transportPublicKey,
    ],
    fill(32, 2),
    fill(16, 3),
    fill(32, 5),
  ];
  const bodyBytes = Result.getOrThrow(encodeCbor(body));
  return Result.getOrThrow(encodeCbor([body, owner.control(RECORD_SIGNATURE_CONTEXT, bodyBytes)]));
})();
const raw = Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('');
const hash = hashRecordBytes(bytes);
const genesisHash = Array.from(hash.toBytes(), (value) => value.toString(16).padStart(2, '0')).join(
  ''
);
const state = Result.getOrThrow(
  exportVerifiedState(
    Result.getOrThrow(
      verifyLedger({
        anchor: Result.getOrThrow(Bytes.genesisHash(hash.toBytes())),
        records: [bytes],
        checkpoint: { head: hash, length: 1 },
      })
    )
  )
);
const hex = (value: Uint8Array) =>
  Array.from(value, (byte) => byte.toString(16).padStart(2, '0')).join('');
const local: E2eeRuntimeLedgerView = {
  stateHex: hex(state.bytes),
  recordsHex: [raw],
  status: {
    workspaceId,
    genesisHash,
    length: 1,
    headHash: genesisHash,
    stateDigest: hex(state.stateDigest.toBytes()),
    position: `p1:${workspaceId}:1:source:0`,
    epoch: 0,
    rotationRequired: false,
    deviceKind: 'personal',
    hasCurrentKey: true,
    continuityPending: false,
  },
};
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  localStorage.clear();
  fixture.session.status = 'authenticated';
  fixture.session.user.id = 'account';
  fixture.workspaceId = workspaceId;
  fixture.cachedUser = null;
  fixture.showTools = false;
  fixture.realTeam = false;
  fixture.workspaces = { status: 'loading' };
  fixture.navigation = [];
  fixture.joinState = undefined;
  fixture.management = undefined;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});
type HostRuntime = NonNullable<PlatformE2eeWorkspaces['runtime']>;
/** The application's real coordinator over a host, as the cloud provider builds it. */
const coordinate = (host: HostRuntime) => {
  const relayed = new Map<string, unknown>();
  const automatic = makeAutomaticPairingRuntime({
    runtime: host,
    relay: {
      pending: () => Effect.succeed([]),
      read: () => Effect.succeed(null),
      exchange: (command) => {
        if (command.context) relayed.set(command.id, command.context);
        return Effect.succeed({
          id: command.id,
          state: command.terminal ?? 'pending',
          context: relayed.get(command.id),
        } as never);
      },
    },
    account: () => 'account',
    workspaces: () => [{ workspaceId, name: 'Protected', genesisHash }],
    deviceName: 'Synthetic phone',
    canPresent: () => true,
    accessLoss: e2eeAccessLoss,
    crypto: globalThis.crypto,
    run: Effect.runPromise,
  });
  // The page's coordinator calls are the completion signals awaited below.
  const pending = new Set<Promise<unknown>>();
  const tracked = Object.fromEntries(
    Object.entries(automatic).map(([name, method]) => [
      name,
      (...args: unknown[]) => {
        const result = (method as (...input: unknown[]) => unknown)(...args);
        if (result instanceof Promise) {
          pending.add(result);
          void result.then(
            () => pending.delete(result),
            () => pending.delete(result)
          );
        }
        return result;
      },
    ])
  );
  const settle = async () => {
    for (let turn = 0; turn < 20; turn++) await act(async () => {});
    while (pending.size > 0)
      await act(async () => {
        await Promise.allSettled([...pending]);
      });
    await act(async () => {});
  };
  return { automatic, runtime: { ...host, ...tracked } as HostRuntime, settle };
};
/** A plain browser asks nothing of the person's devices until they say it is their own. */
const confirmOwnBrowser = async () => {
  const confirm = container.querySelector<HTMLButtonElement>(
    '[data-testid="e2ee-browser-consent-confirm"]'
  );
  await act(async () => confirm!.click());
};
it.each([false, true])(
  'shows local verified state before network, including damaged renderer markers (%s)',
  async (damaged) => {
    if (damaged) {
      localStorage.setItem(`lody-e2ee-genesis-pin:account:${workspaceId}`, 'broken pin');
      localStorage.setItem(`lody-e2ee-known-mode:account:${workspaceId}`, 'broken marker');
    }
    const description =
      Promise.withResolvers<Awaited<ReturnType<PlatformE2eeWorkspaces['describe']>>>();
    const entered = Promise.withResolvers<void>();
    const reads: unknown[] = [];
    const leases = new Set<string>();
    fixture.port = {
      deleteWorkspace: unexpectedE2eeWorkspaceOperation,
      create: async () => {
        throw new Error('unused');
      },
      describe: async () => {
        entered.resolve();
        return description.promise;
      },
      history: async (request) => {
        reads.push(request);
        return {
          workspaceId,
          genesisHash,
          checkpoint: { headHash: genesisHash, length: 1 },
          startIndex: 1,
          recordsHex: [],
          position: local.status.position!,
          nextCursor: null,
        };
      },
      runtime: {
        account: async () => ({ userId: 'account', source: 'offline' }),
        recordCreated: async () => {},
        open: async (id) => {
          leases.add(id);
          return local.status;
        },
        close: async (id) => {
          leases.delete(id);
        },
        readIdentity: async () => ({ workspaceId, genesisHash }),
        status: async () => local.status,
        ledgerView: async () => local,
        ingestLedgerRecords: async () => local.status,
      },
    };
    const Component = Route.options.component as () => ReturnType<typeof createElement>;
    await act(async () => {
      root.render(createElement(Component));
    });
    await entered.promise;
    expect(container.textContent).toBe('1');
    expect(reads).toEqual([]);
    await act(async () => {
      description.resolve({
        workspaceId,
        contentMode: 'e2ee',
        contentModeVersion: 1,
        genesisHash,
        cryptoOrgId: genesisHash,
        activation: 'control-only',
      });
    });
    expect(reads).toEqual([{ workspaceId, after: local.status.position }]);
    await act(async () => root.unmount());
    expect(leases.size).toBe(0);
  }
);

it.each([
  ['custody_unavailable', false, 'open', false],
  ['custody_unavailable', true, 'open', false],
  ['custody_unavailable', true, 'recordCreated', false],
  ['account_unavailable', true, 'open', false],
  ['missing-binding', true, 'open', false],
  ['missing-binding', true, 'open', true],
  ['permissions', true, 'open', false],
  ['closed', true, 'open', false],
  ['custody_unavailable', true, 'open', true],
  ['local-evidence-conflict', true, 'open', false],
  ['conflict', true, 'recordCreated', false],
  ['corrupt', true, 'open', false],
] as const)(
  'keeps read-only verification for %s (pin=%s, at=%s, mismatched pin=%s)',
  async (code, pinned, at, mismatch) => {
    if (pinned)
      saveE2eeGenesisPin(
        localStorage,
        'account',
        workspaceId,
        mismatch ? 'a'.repeat(64) : genesisHash
      );
    const fetched: string[] = [];
    fixture.port = {
      deleteWorkspace: unexpectedE2eeWorkspaceOperation,
      create: async () => {
        throw new Error('unused');
      },
      describe: async () => {
        fetched.push('describe');
        return {
          workspaceId,
          contentMode: 'e2ee',
          contentModeVersion: 1,
          genesisHash,
          cryptoOrgId: genesisHash,
          activation: 'control-only',
        };
      },
      history: async () => ({
        workspaceId,
        genesisHash,
        checkpoint: { headHash: genesisHash, length: 1 },
        startIndex: 0,
        recordsHex: [raw],
        position: local.status.position!,
        nextCursor: null,
      }),
      runtime: {
        recordCreated: async () => {
          if (at === 'recordCreated') throw new Error(`e2ee_${code}`);
        },
        open: async () => {
          throw new Error(`Error invoking remote method 'e2ee:open': Error: e2ee_${code}`);
        },
        close: async () => {},
        status: async () => local.status,
        ledgerView: async () => {
          throw new Error('native view must not be used');
        },
        ingestLedgerRecords: async () => {
          throw new Error('native ingestion must not be used');
        },
      },
    };
    const Component = Route.options.component as () => ReturnType<typeof createElement>;
    await act(async () => root.render(createElement(Component)));
    const availability = [
      'custody_unavailable',
      'account_unavailable',
      'missing-binding',
      'closed',
    ].includes(code);
    expect(container.querySelector('[data-control-state]')?.textContent).toBe(
      availability && !mismatch
        ? code === 'missing-binding'
          ? 'approval-required'
          : '1'
        : 'failed'
    );
    if (code === 'missing-binding')
      expect(container.textContent).not.toContain('e2ee.identity.lostTitle');
    if (!mismatch && ['custody_unavailable', 'corrupt'].includes(code))
      expect(container.textContent).toContain(
        code === 'custody_unavailable' ? 'e2ee.identity.lockedTitle' : 'e2ee.identity.lostTitle'
      );
    expect(fetched).toEqual(availability ? ['describe'] : []);
  }
);

/** A desktop that never opened this workspace; `started` hears whom it asks to let it in. */
const strangerPort = (
  started: string[],
  runtime: Partial<NonNullable<PlatformE2eeWorkspaces['runtime']>> = {}
) =>
  ({
    deleteWorkspace: unexpectedE2eeWorkspaceOperation,
    create: async () => {
      throw new Error('unused');
    },
    describe: async () => ({
      workspaceId,
      contentMode: 'e2ee',
      contentModeVersion: 1,
      genesisHash,
      cryptoOrgId: genesisHash,
      activation: 'control-only',
    }),
    history: async () => ({
      workspaceId,
      genesisHash,
      checkpoint: { headHash: genesisHash, length: 1 },
      startIndex: 0,
      recordsHex: [raw],
      position: local.status.position!,
      nextCursor: null,
    }),
    runtime: {
      ...runtime,
      open: async () => {
        throw new Error("Error invoking remote method 'e2ee.open': Error: e2ee_missing-binding");
      },
      close: async () => {},
      status: async () => local.status,
      automaticPairingState: async () => null,
      startAutomaticPairing: async (id: string) => {
        started.push(id);
        return {
          id: 'synthetic-auto',
          workspaceId,
          workspaceName: 'Native',
          deviceName: 'Desk',
          pairingString: CODE,
          expiresAt: Date.now() + 600_000,
          phase: 'waiting',
        };
      },
    },
  }) as unknown as PlatformE2eeWorkspaces;
// Neither a desktop that never joined this workspace nor a creator switching engines has a
// device binding here. Their next step is approval from another device, never the "local
// identity is unavailable" recovery with its archive-and-reset actions.
it.each([false, true])('asks the other devices without a binding (pin=%s)', async (pinned) => {
  if (pinned) saveE2eeGenesisPin(localStorage, 'account', workspaceId, genesisHash);
  const started: string[] = [];
  fixture.port = strangerPort(started);
  const Component = Route.options.component as () => ReturnType<typeof createElement>;
  await act(async () => root.render(createElement(Component)));
  expect(container.querySelector('[data-testid="e2ee-open-here"]')).not.toBeNull();
  expect(container.textContent).not.toContain('e2ee.identity.lostTitle');
  // It needs no developer mode or beta switch.
  expect(started).toEqual([workspaceId]);
  expect(await shownPairingCode()).toBe(CODE);
});

it.each([
  // Whoever was let in after leaving the invitation may have no other device to ask.
  ['committed', true],
  // The account is a member through another device, and this request still waits or is over.
  ['pending', false],
  ['rejected', false],
] as const)(
  'finishes an invitation this device asked with only once it was allowed (%s)',
  async (state, allowed) => {
    const started: string[] = [];
    const offer: E2eeMemberOffer = {
      version: 2,
      workspaceId,
      genesisHash,
      endorser: '22'.repeat(32),
      token: '33'.repeat(32),
      mode: 'link',
      expiresAt: 2000,
      checkpointPosition: 258,
      checkpointHash: '44'.repeat(32),
    };
    fixture.port = strangerPort(started, {
      pendingMemberJoin: async () => ({ offer, requestId: '55'.repeat(16) }),
    });
    fixture.joinState = state;
    const Component = Route.options.component as () => ReturnType<typeof createElement>;
    await act(async () => root.render(createElement(Component)));
    await act(async () => {});
    if (allowed) {
      const [path, hash] = memberJoinPath(offer).split('#');
      expect(path).toBe(`/join/${offer.token}`);
      expect(fixture.navigation).toContainEqual({
        to: '/join/$token',
        params: { token: offer.token },
        hash,
        replace: true,
      });
      // Nobody is asked to let this device in.
      expect(started).toEqual([]);
    } else {
      expect(fixture.navigation).toEqual([]);
      expect(started).toEqual([workspaceId]);
    }
  }
);

it('opens the local ledger with an expired renderer snapshot and offline main identity, then reconnects', async () => {
  fixture.session.status = 'loading';
  localStorage.setItem('lody_auth_token', 'synthetic-offline-bearer');
  localStorage.setItem(
    'lody:auth-bootstrap',
    JSON.stringify({
      user: { id: 'account', name: 'A', email: 'a@example.test' },
      updatedAt: Date.now() - 8 * 24 * 60 * 60 * 1000,
    })
  );
  let online = false;
  let matchedBearer = false;
  fixture.port = {
    deleteWorkspace: unexpectedE2eeWorkspaceOperation,
    create: async () => {
      throw new Error('unused');
    },
    describe: async () => {
      if (!online) throw new TypeError('Failed to fetch');
      return {
        workspaceId,
        contentMode: 'e2ee',
        contentModeVersion: 1,
        genesisHash,
        cryptoOrgId: genesisHash,
        activation: 'control-only',
      };
    },
    history: async () => ({
      workspaceId,
      genesisHash,
      checkpoint: { headHash: genesisHash, length: 1 },
      startIndex: 1,
      recordsHex: [],
      position: local.status.position!,
      nextCursor: null,
    }),
    runtime: {
      account: async (input) => {
        matchedBearer = input?.token === 'synthetic-offline-bearer';
        return matchedBearer ? { userId: 'account', source: 'offline' } : null;
      },
      recordCreated: async () => {},
      open: async () => local.status,
      close: async () => {},
      status: async () => local.status,
      ingestLedgerRecords: async () => local.status,
      ledgerView: async () => local,
    },
  };
  const Component = Route.options.component as () => ReturnType<typeof createElement>;
  await act(async () => root.render(createElement(Component)));
  expect(matchedBearer).toBe(true);
  expect(container.textContent).toBe('sessions.offline1');
  online = true;
  await act(async () => window.dispatchEvent(new Event('online')));
  expect(container.textContent).toBe('1');
});

it.each([
  ['a page carrying backend-only fields', [] as string[], '1'],
  ['records that fail local validation', ['zz'], 'failed'],
] as const)(
  'catches up through the cloud boundary on %s without reporting the console offline',
  async (_label, recordsHex, shown) => {
    const ingested: unknown[] = [];
    fixture.port = createCloudE2eeWorkspaces({
      session: () => fixture.session as never,
      refreshWorkspaces: async () => {},
      remote: {
        deleteWorkspace: unexpectedE2eeWorkspaceOperation,
        create: async () => {
          throw new Error('unused');
        },
        describe: async () => ({
          workspaceId,
          contentMode: 'e2ee',
          contentModeVersion: 1,
          genesisHash,
          cryptoOrgId: genesisHash,
          activation: 'control-only',
        }),
        // The hosted backend's real reply also reports its storage capacity.
        history: async () =>
          ({
            workspaceId,
            genesisHash,
            checkpoint: { headHash: genesisHash, length: 1 },
            startIndex: 1,
            recordsHex: [...recordsHex],
            position: local.status.position!,
            nextCursor: null,
            ledgerCapacity: {
              limitBytes: 1_000_000,
              observedBytes: 512,
              observedLength: 1,
              nearLimit: false,
            },
          }) as E2eeWorkspaceHistoryPage,
      },
      runtime: {
        account: async () => ({ userId: 'account', source: 'network' }),
        recordCreated: async () => {},
        open: async () => local.status,
        close: async () => {},
        status: async () => local.status,
        ledgerView: async () => local,
        ingestLedgerRecords: async (_id, page) => {
          const captured = capturePage(page);
          if (Result.isFailure(captured)) throw captured.failure;
          ingested.push(captured.success);
          return local.status;
        },
      },
    });
    const Component = Route.options.component as () => ReturnType<typeof createElement>;
    await act(async () => root.render(createElement(Component)));
    expect(container.textContent).not.toContain('sessions.offline');
    expect(container.querySelector('[data-control-state]')?.textContent).toBe(shown);
    if (shown === '1') expect(ingested).toHaveLength(1);
  }
);

it('keeps E2EE identity IPC dormant for an ordinary workspace even while auth is loading', async () => {
  fixture.session.status = 'loading';
  fixture.port = {
    deleteWorkspace: unexpectedE2eeWorkspaceOperation,
    create: async () => {
      throw new Error('unused');
    },
    describe: async () => {
      throw new Error('unused');
    },
    history: async () => {
      throw new Error('unused');
    },
    runtime: {
      account: () => {
        throw new Error('ordinary workspace must not call E2EE account IPC');
      },
      recordCreated: async () => {},
      open: async () => local.status,
      close: async () => {},
      status: async () => local.status,
      ingestLedgerRecords: async () => local.status,
      ledgerView: async () => local,
    },
  };
  function OrdinaryWorkspace() {
    const id = useE2eeAccountId(false);
    return createElement('p', null, id ?? 'ordinary');
  }
  await act(async () => root.render(createElement(OrdinaryWorkspace)));
  expect(container.textContent).toBe('ordinary');
});

function displayPort(
  memberProfiles: NonNullable<PlatformE2eeWorkspaces['memberProfiles']>
): PlatformE2eeWorkspaces {
  return {
    deleteWorkspace: unexpectedE2eeWorkspaceOperation,
    create: async () => {
      throw new Error('unused');
    },
    describe: async ({ workspaceId: id }) => ({
      workspaceId: id,
      contentMode: 'e2ee',
      contentModeVersion: 1,
      genesisHash,
      cryptoOrgId: genesisHash,
      activation: 'control-only',
    }),
    history: async ({ workspaceId: id }) => ({
      workspaceId: id,
      genesisHash,
      checkpoint: { headHash: genesisHash, length: 1 },
      startIndex: 0,
      recordsHex: [raw],
      position: 'position',
      nextCursor: null,
    }),
    memberProfiles,
  };
}

it.each(['identity-lost', 'approval-required'] as const)(
  'a pairing-only host retains public verification without content access while %s',
  async (code) => {
    fixture.port = displayPort(async () => [] as never);
    delete fixture.port.memberProfiles;
    fixture.showTools = true;
    saveE2eeGenesisPin(localStorage, 'account', workspaceId, genesisHash);
    const body: string[] = [];
    let reads = 0;
    fixture.port.runtime = {
      recordCreated: async () => {
        throw new PersonalHostError({ code: 'unsupported' });
      },
      open: async () => {
        reads++;
        throw new PersonalHostError({ code });
      },
      close: async () => {},
      contentStreamsToken: async () => {
        body.push('token');
        throw new Error('unapproved');
      },
      sealContent: async () => {
        body.push('seal');
        throw new Error('unapproved');
      },
    } as unknown as NonNullable<PlatformE2eeWorkspaces['runtime']>;
    const Component = Route.options.component as () => ReturnType<typeof createElement>;
    await act(async () => root.render(createElement(Component)));
    expect(reads).toBe(1);
    expect(container.textContent).toBe('approval-required');
    expect(body).toEqual([]);
  }
);

it('closes only its captured portable reader and spares the workspace reader', async () => {
  fixture.port = displayPort(async () => [] as never);
  delete fixture.port.memberProfiles;
  const readers = new Set(['workspace-reader']);
  const closes: unknown[][] = [];
  let controlReader: string | undefined;
  fixture.port.runtime = {
    readerLeases: 'preallocated-v1',
    recordCreated: async () => {},
    open: async (_id, _checkpoint, expected, requested) => {
      expect(expected).toBe('account');
      controlReader = requested;
      readers.add(requested ?? 'legacy-control-reader');
      return { ...local.status, readerOwner: requested };
    },
    status: async () => local.status,
    ledgerView: async () => local,
    ingestLedgerRecords: async () => local.status,
    close: async (...args) => {
      closes.push(args);
      if (args[2]) readers.delete(args[2]);
      else readers.clear();
    },
  } as NonNullable<PlatformE2eeWorkspaces['runtime']>;
  const Component = Route.options.component as () => ReturnType<typeof createElement>;
  await act(async () => root.render(createElement(Component)));
  expect(controlReader).toBeTypeOf('string');
  await act(async () => root.unmount());
  expect(new Set(closes.map((entry) => JSON.stringify(entry)))).toEqual(
    new Set([JSON.stringify([workspaceId, 'account', controlReader])])
  );
  expect([...readers]).toEqual(['workspace-reader']);
});

it('joins one legacy reader close when member removal and unmount overlap', async () => {
  fixture.port = displayPort(async () => [] as never);
  delete fixture.port.memberProfiles;
  // The content runtime in this same window holds one Electron count.
  let count = 1;
  let calls = 0;
  const removalClose = Promise.withResolvers<void>();
  fixture.port.runtime = {
    recordCreated: async () => {},
    open: async () => {
      count += 1;
      return { ...local.status, readerOwner: 'account-owner' };
    },
    status: async () => local.status,
    ledgerView: async () => local,
    ingestLedgerRecords: async () => {
      throw new Error('e2ee_member_removed');
    },
    refresh: async () => local.status,
    close: async () => {
      calls += 1;
      count = Math.max(0, count - 1);
      await removalClose.promise;
    },
  } as NonNullable<PlatformE2eeWorkspaces['runtime']>;
  const Component = Route.options.component as () => ReturnType<typeof createElement>;
  await act(async () => root.render(createElement(Component)));
  expect(calls).toBe(1);
  await act(async () => root.unmount());
  await act(async () => removalClose.resolve());
  expect(calls).toBe(1);
  expect(count).toBe(1);
});

it('turns a live device revocation into local cleanup and re-pairing guidance, not removal', async () => {
  fixture.port = displayPort(async () => [] as never);
  delete fixture.port.memberProfiles;
  fixture.showTools = true;
  let opens = 0;
  let closes = 0;
  fixture.port.runtime = {
    recordCreated: async () => {},
    open: async () => {
      opens += 1;
      // Main erased this device's identity after the authenticated revocation.
      if (opens > 1)
        throw new Error("Error invoking remote method 'e2ee.open': Error: e2ee_device_revoked");
      return { ...local.status, readerOwner: 'account-owner' };
    },
    status: async () => local.status,
    ledgerView: async () => local,
    ingestLedgerRecords: async () => {
      throw new Error('e2ee_device_revoked');
    },
    refresh: async () => local.status,
    close: async () => {
      closes += 1;
    },
  } as NonNullable<PlatformE2eeWorkspaces['runtime']>;
  const Component = Route.options.component as () => ReturnType<typeof createElement>;
  await act(async () => root.render(createElement(Component)));
  expect(opens).toBe(2);
  expect(closes).toBe(1);
  expect(container.textContent).not.toContain('removed from this workspace');
  // A revoked device lands on the approval guide, with re-pairing guidance.
  const guide = container.querySelector('[data-testid="e2ee-device-approval-guide"]');
  expect(guide?.getAttribute('data-control-state')).toBe('approval-required');
  await confirmOwnBrowser();
  expect(guide?.textContent).toContain('e2ee.approvalGuide.revoked');
});

it.each(['automatic', 'scanned'] as const)(
  'shows a device revoked after it joined (%s) as revoked with pairing again, never as syncing',
  async (joinedBy) => {
    fixture.workspaces = {
      status: 'ready',
      activeWorkspaceId: workspaceId,
      workspaces: [{ id: workspaceId, slug: 'protected-home', name: 'Protected', role: 'member' }],
    };
    fixture.port = displayPort(async () => [] as never);
    delete fixture.port.memberProfiles;
    let revoked = false,
      opens = 0,
      requests = 0;
    // Main's exact public projection after it recorded this device's revocation.
    const refused = (method: string) =>
      new Error(`Error invoking remote method 'e2ee.${method}': Error: e2ee_device_revoked`);
    const joined = { ...local.status, hasDeviceCredential: true };
    const host = {
      recordCreated: async () => {},
      open: async () => {
        opens += 1;
        if (revoked && opens > 1) throw refused('open');
        return { ...joined, readerOwner: 'account-owner' };
      },
      status: async () => {
        if (revoked) throw refused('status');
        return joined;
      },
      refresh: async () => {
        if (revoked) throw refused('refresh');
        return joined;
      },
      ledgerView: async () => local,
      ingestLedgerRecords: async () => {
        if (revoked) throw refused('ingestLedgerRecords');
        return joined;
      },
      close: async () => {},
      // Pairing again draws a fresh requester-shown code.
      requestAccountPairing: async (input: { expiresAt?: number }) => {
        requests += 1;
        return {
          lookupId: 'c3'.repeat(16),
          direction: 'requester-shows',
          pairingString: '50M6-HA79-55MT-KTHA-DANE-PAVB-NF38',
          expiresAt: input.expiresAt,
          status: 'waiting',
          workspaces: [{ workspaceId, name: 'Protected', state: 'pending' }],
        };
      },
      accountPairingRequest: async () => null,
      cancelAccountPairing: async () => {},
    } as unknown as HostRuntime;
    const { automatic, runtime, settle } = coordinate(host);
    try {
      if (joinedBy === 'automatic') {
        // Earlier in this app session the automatic request completed.
        expect(await automatic.startAutomaticPairing(workspaceId)).toMatchObject({
          phase: 'joined',
        });
      } else {
        // A scanned join finished on the page, which then ended the automatic request.
        revoked = true;
        await automatic.startAutomaticPairing(workspaceId).catch(() => null);
        await automatic.cancelAutomaticPairing(workspaceId);
        revoked = false;
      }
      fixture.port.runtime = runtime;
      revoked = true;
      const Component = Route.options.component as () => ReturnType<typeof createElement>;
      await act(async () => root.render(createElement(Component)));
      await settle();
      expect(container.textContent).toContain('e2ee.openHere.revoked.title');
      expect(container.textContent).not.toContain('e2ee.openHere.keys.title');
      expect(requests).toBe(0);
      const again = container.querySelector<HTMLButtonElement>(
        '[data-testid="e2ee-auto-pair-again"]'
      );
      expect(again).not.toBeNull();
      // Pairing again is a new request, never the revoked credential's old approval.
      await act(async () => again!.click());
      await settle();
      expect(container.textContent).not.toContain('e2ee.openHere.revoked.title');
      expect(container.textContent).not.toContain('e2ee.openHere.keys.title');
      expect(container.querySelector('[data-testid="e2ee-open-here"]')).not.toBeNull();
      expect(await shownPairingCode()).toBe('50M6-HA79-55MT-KTHA-DANE-PAVB-NF38');
      expect(requests).toBe(1);
    } finally {
      automatic.disposeAutomaticPairing();
    }
  }
);

it('stops reopening a host that keeps refusing a revoked identity and offers re-pairing', async () => {
  fixture.port = displayPort(async () => [] as never);
  delete fixture.port.memberProfiles;
  fixture.showTools = true;
  let opens = 0;
  // Every reopen reaches the same revoked identity again: one retry, then guidance.
  fixture.port.runtime = {
    recordCreated: async () => {},
    open: async () => {
      opens += 1;
      return { ...local.status, readerOwner: 'account-owner' };
    },
    status: async () => local.status,
    ledgerView: async () => local,
    ingestLedgerRecords: async () => {
      throw new Error('e2ee_device_revoked');
    },
    refresh: async () => local.status,
    close: async () => {},
  } as NonNullable<PlatformE2eeWorkspaces['runtime']>;
  const Component = Route.options.component as () => ReturnType<typeof createElement>;
  await act(async () => root.render(createElement(Component)));
  for (let turn = 0; turn < 20; turn++) await act(async () => {});
  expect(opens).toBe(2);
  await confirmOwnBrowser();
  const guide = container.querySelector('[data-testid="e2ee-device-approval-guide"]');
  expect(guide?.textContent).toContain('e2ee.approvalGuide.revoked');
});

it.each(['describe', 'history'] as const)(
  'reopens a confirmed closed reader before obsolete public %s returns',
  async (paused) => {
    fixture.port = displayPort(async () => [] as never);
    delete fixture.port.memberProfiles;
    const descriptor = await fixture.port.describe({ workspaceId });
    const page = await fixture.port.history({ workspaceId });
    const described = Promise.withResolvers<typeof descriptor>();
    const historical = Promise.withResolvers<typeof page>();
    const entered = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const readers = new Set<string>();
    const ingested: unknown[] = [];
    let descriptions = 0,
      histories = 0;
    fixture.port.describe = async () => {
      if (++descriptions === 1 && paused === 'describe') {
        entered.resolve();
        return described.promise;
      }
      return descriptor;
    };
    fixture.port.history = async () => {
      if (++histories === 1 && paused === 'history') {
        entered.resolve();
        return historical.promise;
      }
      return page;
    };
    fixture.port.runtime = {
      readerLeases: 'preallocated-v1',
      recordCreated: async () => {},
      open: async (_id, _checkpoint, expected, requested) => {
        expect(expected).toBe('account');
        readers.add(requested!);
        return { ...local.status, readerOwner: requested };
      },
      close: async (_id, expected, reader) => {
        expect(expected).toBe('account');
        readers.delete(reader!);
        closed.resolve();
      },
      status: async () => local.status,
      ledgerView: async () => local,
      ingestLedgerRecords: async (_id, received) => {
        ingested.push(received);
        return local.status;
      },
    } as NonNullable<PlatformE2eeWorkspaces['runtime']>;
    const Component = Route.options.component as () => ReturnType<typeof createElement>;
    try {
      await act(async () => root.render(createElement(Component)));
      await entered.promise;
      expect(container.querySelector('[data-control-state]')?.textContent).toBe('1');
      await act(async () => root.unmount());
      await closed.promise;
      expect(readers.size).toBe(0);
      root = createRoot(container);
      await act(async () => root.render(createElement(Component)));
      expect(container.querySelector('[data-control-state]')?.textContent).toBe('1');
      expect(readers.size).toBe(1);
      const current = [...readers];
      const received = [...ingested];
      // Late, conflicting public results belong only to the disposed lifetime.
      await act(async () => {
        described.resolve({ ...descriptor, genesisHash: 'ff'.repeat(32) } as typeof descriptor);
        historical.resolve({ ...page, recordsHex: ['00'] });
      });
      expect(container.querySelector('[data-control-state]')?.textContent).toBe('1');
      expect([...readers]).toEqual(current);
      expect(ingested).toEqual(received);
    } finally {
      await act(async () => {
        described.resolve(descriptor);
        historical.resolve(page);
      });
    }
  }
);

it('does not let an old public-directory read block a newly available protected host', async () => {
  const described =
    Promise.withResolvers<Awaited<ReturnType<PlatformE2eeWorkspaces['describe']>>>();
  const entered = Promise.withResolvers<void>();
  fixture.port = displayPort(async () => [] as never);
  const descriptor = await fixture.port.describe({ workspaceId });
  fixture.port.describe = async () => {
    entered.resolve();
    return described.promise;
  };
  const Component = Route.options.component as () => ReturnType<typeof createElement>;
  try {
    await act(async () => root.render(createElement(Component)));
    await entered.promise;
    await act(async () => root.unmount());
    fixture.port = displayPort(async () => [] as never);
    fixture.port.runtime = {
      open: async () => local.status,
      recordCreated: async () => {},
      close: async () => {},
      status: async () => local.status,
      ledgerView: async () => local,
      ingestLedgerRecords: async () => local.status,
    };
    root = createRoot(container);
    await act(async () => root.render(createElement(Component)));
    expect(container.querySelector('[data-control-state]')?.textContent).toBe('1');
  } finally {
    await act(async () => described.resolve(descriptor));
  }
});

it('retains an incomplete cold reader across remounts while independent workspaces remain usable', async () => {
  const opened = Promise.withResolvers<typeof local.status>();
  const entered = Promise.withResolvers<void>();
  const incomplete = Object.assign(new Error('close incomplete'), { owner: {} });
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  const attempts: string[] = [];
  let blocked = true;
  let firstReader: string | undefined;
  fixture.port = displayPort(async () => [] as never);
  delete fixture.port.memberProfiles;
  fixture.port.runtime = {
    readerLeases: 'preallocated-v1',
    recordCreated: async () => {},
    open: async (id, _checkpoint, _account, reader) => {
      attempts.push(id);
      if (attempts.length === 1) {
        firstReader = reader;
        entered.resolve();
        return opened.promise;
      }
      return { ...local.status, workspaceId: id, readerOwner: reader };
    },
    status: async (id) => ({ ...local.status, workspaceId: id }),
    ledgerView: async (id) => ({ ...local, status: { ...local.status, workspaceId: id } }),
    ingestLedgerRecords: async (id) => ({ ...local.status, workspaceId: id }),
    close: async (id, account, reader) => {
      expect(account).toBe('account');
      if (id === workspaceId && reader === firstReader && blocked) throw incomplete;
    },
  } as NonNullable<PlatformE2eeWorkspaces['runtime']>;
  const Component = Route.options.component as () => ReturnType<typeof createElement>;
  try {
    await act(async () => root.render(createElement(Component)));
    await entered.promise;
    await act(async () => root.unmount());
    // The replacement knows a genesis that the cancelled cold open has not returned.
    saveE2eeGenesisPin(localStorage, 'account', workspaceId, genesisHash);
    root = createRoot(container);
    await act(async () => root.render(createElement(Component)));
    expect(container.textContent).toBe('failed');
    expect(attempts).toEqual([workspaceId]);
    fixture.workspaceId = 'independent-workspace';
    await act(async () => root.render(createElement(Component)));
    expect(attempts).toEqual([workspaceId, 'independent-workspace']);
    expect(container.querySelector('[data-control-state]')?.textContent).toBe('1');
    blocked = false;
    await act(async () => opened.resolve({ ...local.status, readerOwner: firstReader }));
    fixture.workspaceId = workspaceId;
    await act(async () => root.render(createElement(Component)));
    expect(attempts).toEqual([workspaceId, 'independent-workspace', workspaceId]);
    expect(container.textContent).toBe('1');
    expect(errors.mock.calls).not.toEqual([]);
    expect(errors.mock.calls.every((entry) => entry.length === 1)).toBe(true);
  } finally {
    blocked = false;
    await act(async () => opened.resolve({ ...local.status, readerOwner: firstReader }));
    errors.mockRestore();
  }
});

it('offers the routed workspace only after a successful approved host open', async () => {
  fixture.showTools = true;
  fixture.workspaces = {
    status: 'ready',
    activeWorkspaceId: workspaceId,
    workspaces: [{ id: workspaceId, slug: 'protected-home', name: 'Protected', role: 'member' }],
  };
  fixture.port = displayPort(async () => [] as never);
  delete fixture.port.memberProfiles;
  let approved = false;
  fixture.port.runtime = {
    open: async () => {
      if (!approved) throw new PersonalHostError({ code: 'approval-required' });
      return local.status;
    },
    status: async () => local.status,
    ledgerView: async () => local,
    ingestLedgerRecords: async () => local.status,
    recordCreated: async () => {
      throw new PersonalHostError({ code: 'unsupported' });
    },
    close: async () => {},
  } as unknown as NonNullable<PlatformE2eeWorkspaces['runtime']>;
  const Component = Route.options.component as () => ReturnType<typeof createElement>;
  await act(async () => root.render(createElement(Component)));
  expect(container.querySelector('[data-open-workspace]')).toBeNull();
  approved = true;
  await act(async () => window.dispatchEvent(new Event('online')));
  const open = container.querySelector<HTMLButtonElement>('[data-open-workspace]');
  expect(open).not.toBeNull();
  await act(async () => open!.click());
  expect(fixture.navigation).toEqual([
    { to: '/$workspaceName/chat', params: { workspaceName: 'protected-home' } },
  ]);
});

// Account-wide pairing spec: the new device advances automatically and opens the
// workspace once the current key is installed.
// Workspaces join independently: the request as a whole stays waiting while
// another workspace it asked for is still pending (or was not selected).
it('opens the workspace by itself once account pairing joins this device to it, while another requested workspace is still pending', async () => {
  fixture.workspaces = {
    status: 'ready',
    activeWorkspaceId: workspaceId,
    workspaces: [{ id: workspaceId, slug: 'protected-home', name: 'Protected', role: 'member' }],
  };
  fixture.port = displayPort(async () => [] as never);
  let joined = false;
  const { automatic, runtime, settle } = coordinate({
    open: async () => {
      if (!joined)
        throw new Error("Error invoking remote method 'e2ee.open': Error: e2ee_missing-binding");
      return { ...local.status, hasDeviceCredential: true };
    },
    status: async () => local.status,
    ledgerView: async () => ({
      ...local,
      status: { ...local.status, hasDeviceCredential: true },
    }),
    ingestLedgerRecords: async () => local.status,
    recordCreated: async () => {
      throw new PersonalHostError({ code: 'unsupported' });
    },
    close: async () => {},
    requestAccountPairing: async () => {
      throw new Error('retained request must not be replaced');
    },
    accountPairingRequest: async () => {
      joined = true;
      return {
        direction: 'requester-shows',
        pairingString: '50M6-HA79-55MT',
        expiresAt: Date.now() + 600_000,
        status: 'waiting',
        workspaces: [
          { workspaceId, name: 'Protected', state: 'joined' },
          { workspaceId: 'other-workspace', name: 'Other', state: 'pending' },
        ],
      };
    },
  } as unknown as HostRuntime);
  fixture.port.runtime = runtime;
  const Component = Route.options.component as () => ReturnType<typeof createElement>;
  await act(async () => root.render(createElement(Component)));
  await settle();
  automatic.disposeAutomaticPairing();
  expect(fixture.navigation).toEqual([
    { to: '/$workspaceName/chat', params: { workspaceName: 'protected-home' } },
  ]);
  expect(readE2eeSetup(localStorage, 'account', workspaceId).arrival).toBe('linked');
});

// A device that lost its access pairs again with a new request: the one that let it in
// before still reads as joined, and would leave it waiting for nothing.
it('asks anew after a revocation instead of counting the earlier request that joined', async () => {
  fixture.port = displayPort(async () => [] as never);
  delete fixture.port.memberProfiles;
  const request = {
    lookupId: 'c3'.repeat(16),
    direction: 'requester-shows',
    pairingString: null as string | null,
    expiresAt: Date.now() + 600_000,
    status: 'joined',
    workspaces: [{ workspaceId, name: 'Protected', state: 'joined' }],
  };
  let last = request;
  const { automatic, runtime, settle } = coordinate({
    open: async () => {
      throw new Error("Error invoking remote method 'e2ee.open': Error: e2ee_device_revoked");
    },
    status: async () => local.status,
    close: async () => {},
    accountPairingRequest: async () => last,
    requestAccountPairing: async ({ expiresAt }: { expiresAt: number }) => {
      last = {
        lookupId: 'd4'.repeat(16),
        direction: 'requester-shows',
        pairingString: CODE,
        expiresAt,
        status: 'waiting',
        workspaces: [{ workspaceId, name: 'Protected', state: 'pending' }],
      };
      return last;
    },
  } as unknown as HostRuntime);
  fixture.port.runtime = runtime;
  const Component = Route.options.component as () => ReturnType<typeof createElement>;
  await act(async () => root.render(createElement(Component)));
  await settle();
  automatic.disposeAutomaticPairing();
  expect(await shownPairingCode()).toBe(CODE);
});

// The host records a join even when its best-effort key round failed, so joined
// can precede the current epoch key. Content must not open on a joined device
// that cannot decrypt the current epoch.
it.each(['held-native-round', 'late-key-notification'])(
  'keeps automatic syncing until the key arrives, then navigates without another click (%s)',
  async (mode) => {
    fixture.session.user.id = 'automatic-native-key-' + mode;
    fixture.workspaces = {
      status: 'ready',
      activeWorkspaceId: workspaceId,
      workspaces: [{ id: workspaceId, slug: 'protected-home', name: 'Protected', role: 'member' }],
    };
    fixture.port = displayPort(async () => [] as never);
    const key = Promise.withResolvers<void>();
    let updated: (() => void) | undefined;
    let joined = false,
      installed = false;
    const status = () => ({
      ...local.status,
      hasDeviceCredential: true,
      hasCurrentKey: installed,
      writeEpoch: installed ? 0 : null,
    });
    fixture.port.runtime = {
      open: async () => {
        if (!joined) throw new Error('e2ee_missing-binding');
        return status();
      },
      status: async () => status(),
      ledgerView: async () => ({ ...local, status: status() }),
      ingestLedgerRecords: async () => status(),
      recordCreated: async () => {
        throw new PersonalHostError({ code: 'unsupported' });
      },
      close: async () => {},
      refresh: async (_id: string, options?: { keyMode?: string }) => {
        if (options?.keyMode !== 'receive' && options?.keyMode !== 'full')
          throw new Error('keys were not requested');
        if (mode === 'held-native-round') {
          await key.promise;
          installed = true;
        }
        return status();
      },
      subscribeAutomaticPairing: (listener: () => void) => {
        updated = listener;
        return () => {
          updated = undefined;
        };
      },
      startAutomaticPairing: async () => {
        throw new Error('must resume retained attempt');
      },
      automaticPairingState: async () => {
        joined = true;
        return {
          id: 'synthetic-auto',
          workspaceId,
          workspaceName: 'Protected',
          deviceName: 'Synthetic phone',
          expiresAt: Date.now() + 600_000,
          pairingString: '50M6-HA79-55MT-KTHA-DANE-PAVB-NF38',
          phase: installed ? 'joined' : 'syncing',
        };
      },
    } as unknown as NonNullable<PlatformE2eeWorkspaces['runtime']>;
    const Component = Route.options.component as () => ReturnType<typeof createElement>;
    await act(async () => root.render(createElement(Component)));
    await act(async () => {});
    expect(fixture.navigation).toEqual([]);
    expect(container.textContent).toContain('e2ee.openHere.keys.title');
    expect(container.querySelector('[data-control-state]')).toBeNull();
    await act(async () => {
      if (mode === 'held-native-round') key.resolve();
      else {
        installed = true;
        updated?.();
      }
    });
    await act(async () => {});
    expect(fixture.navigation).toEqual([
      { to: '/$workspaceName/chat', params: { workspaceName: 'protected-home' } },
    ]);
  }
);

const keyRequestPort = (refresh: (options?: { keyMode?: string }) => Promise<void>) => {
  fixture.workspaces = {
    status: 'ready',
    activeWorkspaceId: workspaceId,
    workspaces: [{ id: workspaceId, slug: 'protected-home', name: 'Protected', role: 'member' }],
  };
  fixture.port = displayPort(async () => [] as never);
  let joined = false;
  let keyInstalled = false;
  const status = () => ({
    ...local.status,
    hasCurrentKey: keyInstalled,
    writeEpoch: keyInstalled ? 0 : null,
    hasDeviceCredential: true,
  });
  fixture.port.runtime = {
    open: async () => {
      if (!joined)
        throw new Error("Error invoking remote method 'e2ee.open': Error: e2ee_missing-binding");
      return status();
    },
    refresh: async (_: string, options?: { keyMode?: string }) => {
      await refresh(options);
      keyInstalled = true;
      return status();
    },
    status: async () => status(),
    ledgerView: async () => ({ ...local, status: status() }),
    ingestLedgerRecords: async () => status(),
    recordCreated: async () => {
      throw new PersonalHostError({ code: 'unsupported' });
    },
    close: async () => {},
    startAutomaticPairing: async () => {
      throw new Error('retained request must not be replaced');
    },
    automaticPairingState: async () => {
      joined = true;
      return {
        id: 'synthetic-auto',
        workspaceId,
        workspaceName: 'Protected',
        deviceName: 'Synthetic phone',
        expiresAt: Date.now() + 600_000,
        pairingString: null,
        phase: 'joined',
      };
    },
  } as unknown as NonNullable<PlatformE2eeWorkspaces['runtime']>;
};

it('receives the approved device key after a transient reader handoff without showing permanent failure', async () => {
  fixture.session.user.id = 'account-key-transient';
  let attempts = 0;
  keyRequestPort(async () => {
    if (++attempts === 1) throw new Error('e2ee_not_open');
  });
  const diagnostics = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.useFakeTimers();
  try {
    const Component = Route.options.component as () => ReturnType<typeof createElement>;
    await act(async () => root.render(createElement(Component)));
    await act(async () => {});
    expect(fixture.navigation).toEqual([]);
    expect(container.querySelector('[data-testid="e2ee-keys-on-the-way"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="e2ee-keys-again"]')).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(fixture.navigation).toEqual([
      { to: '/$workspaceName/chat', params: { workspaceName: 'protected-home' } },
    ]);
  } finally {
    vi.useRealTimers();
    diagnostics.mockRestore();
  }
});

it('offers manual key receipt retry after exhausting the bounded automatic recovery window', async () => {
  fixture.session.user.id = 'account-key-retry';
  let unavailable = true;
  keyRequestPort(async () => {
    if (unavailable) throw new Error('e2ee_key_round_failed');
  });
  const diagnostics = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.useFakeTimers();
  try {
    const Component = Route.options.component as () => ReturnType<typeof createElement>;
    await act(async () => root.render(createElement(Component)));
    await act(async () => {});
    await act(async () => {
      await vi.advanceTimersByTimeAsync(61_100);
    });
    expect(fixture.navigation).toEqual([]);
    unavailable = false;
    const retry = container.querySelector<HTMLButtonElement>('[data-testid="e2ee-keys-again"]');
    await act(async () => retry!.click());
    expect(fixture.navigation).toEqual([
      { to: '/$workspaceName/chat', params: { workspaceName: 'protected-home' } },
    ]);
  } finally {
    vi.useRealTimers();
    diagnostics.mockRestore();
  }
});

it('asks for the keys again on request while the first round is still unanswered', async () => {
  fixture.session.user.id = 'account-key-slow';
  let rounds = 0;
  keyRequestPort(() => (++rounds === 1 ? new Promise(() => {}) : Promise.resolve()));
  vi.useFakeTimers();
  try {
    const Component = Route.options.component as () => ReturnType<typeof createElement>;
    await act(async () => root.render(createElement(Component)));
    await act(async () => {});
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(fixture.navigation).toEqual([]);
    const again = container.querySelector<HTMLButtonElement>('[data-testid="e2ee-keys-again"]');
    await act(async () => again!.click());
    expect(fixture.navigation).toEqual([
      { to: '/$workspaceName/chat', params: { workspaceName: 'protected-home' } },
    ]);
  } finally {
    vi.useRealTimers();
  }
});

// The join and its single key request outlive the control page: remounting it for the
// same account and workspace asks the host nothing new, and still opens the workspace
// once the requested key is installed.
it('asks for the key once across a remount of the same account and workspace, then opens the workspace', async () => {
  fixture.session.user.id = 'account-key-remount';
  const keyRefreshes: unknown[] = [];
  const keyInstall = Promise.withResolvers<void>();
  keyRequestPort(async (options) => {
    keyRefreshes.push(options);
    await keyInstall.promise;
  });
  const Component = Route.options.component as () => ReturnType<typeof createElement>;
  await act(async () => root.render(createElement(Component)));
  await act(async () => {});
  expect(keyRefreshes).toEqual([{ keyMode: 'receive' }]);
  await act(async () => root.unmount());
  root = createRoot(container);
  await act(async () => root.render(createElement(Component)));
  await act(async () => {});
  expect(keyRefreshes).toEqual([{ keyMode: 'receive' }]);
  expect(fixture.navigation).toEqual([]);
  await act(async () => keyInstall.resolve());
  await act(async () => {});
  expect(keyRefreshes).toEqual([{ keyMode: 'receive' }]);
  expect(fixture.navigation).toEqual([
    { to: '/$workspaceName/chat', params: { workspaceName: 'protected-home' } },
  ]);
});

// "Workspaces" must lead to the workspaces the account already has. The create
// route is where a mobile account at its plan limit has no way forward, and this
// workspace's own chat route would hand an unopened encrypted workspace straight
// back to this page.
it.each([
  [
    'another ordinary workspace',
    [{ id: 'workspace-team', slug: 'team', name: 'Team', role: 'owner' }],
    { to: '/$workspaceName/chat', params: { workspaceName: 'team' } },
  ],
  [
    'only encrypted workspaces',
    [
      {
        id: 'workspace-other',
        slug: 'other-vault',
        name: 'Vault',
        role: 'owner',
        contentMode: 'e2ee',
      },
    ],
    { to: '/$workspaceName/chat', params: { workspaceName: 'protected-home' } },
  ],
])('returns "Workspaces" to the account\'s workspaces with %s', async (_, others, target) => {
  fixture.workspaces = {
    status: 'ready',
    activeWorkspaceId: workspaceId,
    workspaces: [
      {
        id: workspaceId,
        slug: 'protected-home',
        name: 'Protected',
        role: 'owner',
        contentMode: 'e2ee',
      },
      ...others,
    ],
  };
  // The just-created encrypted workspace is also the remembered one.
  writePreferredWorkspaceSlug('protected-home');
  fixture.port = displayPort(async () => [] as never);
  fixture.port.runtime = {
    open: async () => local.status,
    status: async () => local.status,
    ledgerView: async () => local,
    ingestLedgerRecords: async () => local.status,
    recordCreated: async () => {
      throw new PersonalHostError({ code: 'unsupported' });
    },
    close: async () => {},
  } as unknown as NonNullable<PlatformE2eeWorkspaces['runtime']>;
  const Component = Route.options.component as () => ReturnType<typeof createElement>;
  await act(async () => root.render(createElement(Component)));
  await act(async () => container.querySelector<HTMLButtonElement>('[data-back]')!.click());
  expect(fixture.navigation).toEqual([target]);
});

// Two encrypted workspaces that both wait for this device led from one to the other and back.
it.each([
  ['does not open here either', 'missing-binding', false],
  ['opens here', null, true],
  ['nobody could check', 'network', true],
] as const)(
  'offers to leave for another encrypted workspace only where it leads anywhere: one that %s',
  async (_, refusal, leads) => {
    fixture.session.user.id = `account-leaves-${refusal}`;
    const other = { id: 'workspace-other', slug: 'other-vault', name: 'Vault' };
    fixture.workspaces = {
      status: 'ready',
      activeWorkspaceId: workspaceId,
      workspaces: [
        { id: workspaceId, slug: 'protected-home', name: 'Protected' },
        { ...other, genesisHash: '22'.repeat(32) },
      ].map((item) => ({ genesisHash, role: 'member', contentMode: 'e2ee', ...item })),
    } as WorkspacesState;
    fixture.port = displayPort(async () => [] as never);
    delete fixture.port.memberProfiles;
    fixture.port.runtime = {
      open: async () => {
        throw new Error("Error invoking remote method 'e2ee.open': Error: e2ee_missing-binding");
      },
      close: async () => {},
      readIdentity: async (input: { workspaceId: string }) => {
        if (input.workspaceId === workspaceId) throw new Error('e2ee_missing-binding');
        if (refusal === 'network') throw new TypeError('Failed to fetch');
        if (refusal) throw new Error(`e2ee_${refusal}`);
        return { workspaceId: input.workspaceId, genesisHash: '22'.repeat(32) };
      },
      automaticPairingState: async () => ({
        id: 'synthetic-auto',
        workspaceId,
        workspaceName: 'Protected',
        deviceName: 'Desk',
        pairingString: CODE,
        expiresAt: Date.now() + 600_000,
        phase: 'waiting',
      }),
      startAutomaticPairing: async () => {
        throw new Error('must resume the waiting request');
      },
    } as unknown as HostRuntime;
    const Component = Route.options.component as () => ReturnType<typeof createElement>;
    await act(async () => root.render(createElement(Component)));
    await act(async () => {});
    const find = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    expect(find('e2ee-open-here')).not.toBeNull();
    expect(find('e2ee-pairing-back') !== null).toBe(leads);
    await act(async () => find('e2ee-lost-access-entry')!.click());
    expect(container.textContent!.includes('e2ee.away.ask.device')).toBe(leads);
    if (!leads) return;
    await act(async () => find('e2ee-pairing-back')!.click());
    await act(async () => find('e2ee-pairing-back')!.click());
    expect(fixture.navigation).toEqual([
      { to: '/$workspaceName/chat', params: { workspaceName: other.slug } },
    ]);
  }
);

it('shows verified history during a slow or failed directory and recovers labels on refresh', async () => {
  const pending =
    Promise.withResolvers<
      Awaited<ReturnType<NonNullable<PlatformE2eeWorkspaces['memberProfiles']>>>
    >();
  let count = 0;
  fixture.port = displayPort(() =>
    ++count === 1
      ? pending.promise
      : Promise.resolve({
          workspaceId,
          profiles: [{ cryptoUserId: '02'.repeat(32), name: 'Recovered label', image: null }],
        })
  );
  const Component = Route.options.component as () => ReturnType<typeof createElement>;
  await act(async () => root.render(createElement(Component)));
  expect(container.textContent).toBe('1');
  await act(async () => pending.reject(new Error('directory unavailable')));
  expect(container.textContent).toBe('1');
  await act(async () => window.dispatchEvent(new Event('online')));
  expect(container.textContent).toBe('1 Recovered label');
});

it.each(['account', 'workspace'] as const)(
  'ignores a late display directory after %s changes',
  async (change) => {
    const pending =
      Promise.withResolvers<
        Awaited<ReturnType<NonNullable<PlatformE2eeWorkspaces['memberProfiles']>>>
      >();
    let count = 0;
    fixture.port = displayPort(async ({ workspaceId: id }) =>
      ++count === 1
        ? pending.promise
        : {
            workspaceId: id,
            profiles: [{ cryptoUserId: '02'.repeat(32), name: 'Current label', image: null }],
          }
    );
    const Component = Route.options.component as () => ReturnType<typeof createElement>;
    await act(async () => root.render(createElement(Component)));
    if (change === 'account') fixture.session.user.id = 'next-account';
    else fixture.workspaceId = 'next-workspace';
    await act(async () => root.render(createElement(Component)));
    expect(container.textContent).toBe('1 Current label');
    await act(async () =>
      pending.resolve({
        workspaceId,
        profiles: [{ cryptoUserId: '02'.repeat(32), name: 'Stale label', image: null }],
      })
    );
    expect(container.textContent).toBe('1 Current label');
  }
);

// Genuine v2 records on the vector's genesis and declaration: member admission, then promotion.
const roleRecords = await roleChangeRecords();
function roleLedger(length: 2 | 3 | 4): E2eeRuntimeLedgerView {
  const records = roleRecords.slice(0, length);
  const headHash = records.at(-1)!.hash;
  const view = Result.getOrThrow(
    verifyLedger({
      anchor: Result.getOrThrow(
        Bytes.genesisHash(Uint8Array.from(Buffer.from(vector.anchor, 'hex')))
      ),
      records: records.map((record) => Uint8Array.from(Buffer.from(record.hex, 'hex'))),
      checkpoint: {
        head: hashRecordBytes(Uint8Array.from(Buffer.from(records.at(-1)!.hex, 'hex'))),
        length,
      },
    })
  );
  const saved = Result.getOrThrow(exportVerifiedState(view));
  return {
    recordsHex: records.map((record) => record.hex),
    stateHex: hex(saved.bytes),
    status: {
      ...local.status,
      genesisHash: vector.anchor,
      length,
      headHash,
      stateDigest: hex(saved.stateDigest.toBytes()),
      position: `p1:${workspaceId}:${length}:source:0`,
      memberRole: 'owner',
      hasDeviceCredential: true,
    },
  };
}

function roleChangePort(initialLength: 2 | 3 = 3) {
  let current = roleLedger(initialLength);
  const promoted = roleLedger(4);
  const drain = Promise.withResolvers<void>();
  let readers = 0;
  fixture.port = displayPort(async () => [] as never);
  delete fixture.port.memberProfiles;
  fixture.port.describe = async () => ({
    workspaceId,
    genesisHash: vector.anchor,
    cryptoOrgId: vector.anchor,
    contentMode: 'e2ee',
    contentModeVersion: 1,
    activation: 'control-only',
  });
  fixture.port.history = async () => ({
    workspaceId,
    genesisHash: vector.anchor,
    checkpoint: { length: current.status.length, headHash: current.status.headHash },
    startIndex: current.status.length,
    recordsHex: [],
    nextCursor: null,
    position: current.status.position!,
  });
  fixture.port.runtime = {
    recordCreated: async () => {},
    open: async () => {
      readers++;
      return current.status;
    },
    close: async () => {
      readers--;
      await drain.promise;
    },
    status: async () => current.status,
    ledgerView: async () => {
      if (!readers) throw new Error('e2ee_not_open');
      return current;
    },
    ingestLedgerRecords: async () => current.status,
    setMemberRole: async (_workspace, member, role) => {
      expect(member).toBe('0b'.repeat(16));
      expect(role).toBe('admin');
      current = promoted;
    },
    removeMember: async () => {
      throw new Error('unused');
    },
  } as NonNullable<PlatformE2eeWorkspaces['runtime']>;
  return {
    port: fixture.port,
    drain,
    promoted,
    readers: () => readers,
  };
}
const renderedRoles = () =>
  container.querySelector('[data-member-roles]')?.getAttribute('data-member-roles');

function renderCreatorAuth(overrides: Partial<AuthenticatedConvexContextValue> = {}) {
  const auth: AuthenticatedConvexContextValue = {
    authSessionId: 'session-a',
    isLoading: false,
    isAuthenticated: true,
    confirmedUnauthenticated: false,
    isRecovering: false,
    claimAutomaticCommand: () => false,
    requestAuthRecovery: () => {},
    ...overrides,
  };
  return act(async () =>
    root.render(
      <AuthenticatedConvexContext.Provider value={auth}>
        <E2eeWorkspaceConsole workspaceId={workspaceId} presentation="page" blocked />
      </AuthenticatedConvexContext.Provider>
    )
  );
}

it.each(['signed out', 'session replaced', 'exhausted', 'timeout', 'denied', 'unmounted'])(
  'ends the pending creator read without replay when %s',
  async (end) => {
    const { port } = roleChangePort();
    saveE2eeGenesisPin(localStorage, 'account', workspaceId, vector.anchor);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => vi.useRealTimers());
    const reads: string[] = [];
    port.runtime!.open = async () => {
      throw new Error('e2ee_missing-binding');
    };
    port.describe = async ({ workspaceId }) => {
      reads.push(workspaceId);
      throw new ConvexError({ kind: 'lody.auth', code: 'unauthenticated' });
    };
    await renderCreatorAuth({ isLoading: true, isAuthenticated: false });
    expect(container.querySelector('[data-control-state]')?.textContent).toBe('loading');
    if (end === 'unmounted') {
      await act(async () => root.render(null));
      expect(vi.getTimerCount()).toBe(0);
    } else if (end === 'timeout') await act(async () => vi.advanceTimersByTime(30_000));
    else if (end === 'session replaced') await renderCreatorAuth({ authSessionId: 'session-b' });
    else if (end === 'denied') await renderCreatorAuth();
    else
      await renderCreatorAuth({
        isAuthenticated: false,
        confirmedUnauthenticated: end === 'signed out',
      });
    if (end !== 'unmounted') {
      expect(container.querySelector('[data-control-state]')?.getAttribute('data-failure')).toBe(
        'auth'
      );
      await renderCreatorAuth();
    }
    expect(reads).toEqual(end === 'denied' ? [workspaceId] : []);
    expect(await shownPairingCode()).toBeUndefined();
  }
);

it.each(['single page', 'matching suffix', 'fork'] as const)(
  'checks the creator checkpoint before requesting approval on a host without a binding (%s)',
  async (branch) => {
    vi.setSystemTime(NOW);
    onTestFinished(() => vi.useRealTimers());
    const { port, promoted } = roleChangePort();
    saveE2eeGenesisPin(localStorage, 'account', workspaceId, vector.anchor);
    retainObservedLedgerTip(localStorage, 'account', workspaceId, hostLedgerHistory(promoted));
    const observed = readObservedLedgerTip(localStorage, 'account', workspaceId);
    const records = branch === 'fork' ? vector.records.slice(0, 4) : roleRecords;
    const checkpoint = { length: records.length, headHash: records.at(-1)!.hash };
    const firstPage = Promise.withResolvers<void>();
    const suffix = Promise.withResolvers<void>();
    const paged = branch !== 'single page';
    const reads: string[] = [];
    const history: PlatformE2eeWorkspaces['history'] = async ({ cursor }) => {
      reads.push(cursor ?? 'first');
      if (cursor) await suffix.promise;
      else if (paged) await firstPage.promise;
      const startIndex = cursor ? 2 : 0;
      const nextCursor = paged && !cursor ? 'suffix' : null;
      return {
        workspaceId,
        genesisHash: vector.anchor,
        checkpoint,
        position: 'position',
        startIndex,
        nextCursor,
        recordsHex: records
          .slice(startIndex, nextCursor ? 2 : undefined)
          .map((record) => record.hex),
      };
    };
    const pairingString = '50M6-HA79-55MT-KTHA-DANE-PAVB-NF38';
    const requests: string[] = [];
    fixture.port = {
      ...port,
      describe: (input) => {
        reads.push('describe');
        return port.describe(input);
      },
      history,
      runtime: {
        ...port.runtime!,
        open: async () => {
          reads.push('open');
          throw new Error('e2ee_missing-binding');
        },
        automaticPairingState: async () => null,
        startAutomaticPairing: async (id) => {
          requests.push(id);
          return {
            id: 'new-device',
            workspaceId: id,
            workspaceName: 'Protected',
            deviceName: 'Desktop',
            expiresAt: Date.now() + 600_000,
            pairingString,
            phase: 'waiting',
          };
        },
      },
    };
    if (paged) {
      await renderCreatorAuth({ isLoading: true, isAuthenticated: false });
      expect(reads).toEqual(['open']);
      expect(requests).toEqual([]);
      await renderCreatorAuth();
      expect(reads).toEqual(['open', 'describe', 'first']);
      await renderCreatorAuth({ isAuthenticated: false, isLoading: true, isRecovering: true });
      await act(async () => firstPage.resolve());
      expect(reads).toEqual(['open', 'describe', 'first']);
      await renderCreatorAuth();
      expect(reads).toEqual(['open', 'describe', 'first', 'suffix']);
      expect(requests).toEqual([]);
    } else {
      await act(async () =>
        root.render(<E2eeWorkspaceConsole workspaceId={workspaceId} presentation="page" blocked />)
      );
    }
    await act(async () => suffix.resolve());
    if (branch !== 'fork') {
      expect(await shownPairingCode()).toBe(pairingString);
      expect(requests).toEqual([workspaceId]);
    } else {
      expect(container.querySelector('[data-control-state]')?.textContent).toBe('failed');
      expect(requests).toEqual([]);
    }
    expect(fixture.navigation).toEqual([]);
    expect(readE2eeGenesisPin(localStorage, 'account', workspaceId)).toBe(vector.anchor);
    expect(readObservedLedgerTip(localStorage, 'account', workspaceId)).toEqual(observed);
  }
);

function liveLedgerPort() {
  const f = roleChangePort(2);
  let local = roleLedger(2);
  let remote = local;
  let changed!: (head: E2eeWorkspaceLedgerHead) => void;
  let failed!: (error: unknown) => void;
  let subscribed = false;
  const requests: string[] = [];
  let hold: Promise<E2eeWorkspaceHistoryPage> | undefined;
  Object.assign(f.port.runtime!, {
    status: async () => local.status,
    ledgerView: async () => local,
    ingestLedgerRecords: async (_id: string, page: E2eeWorkspaceHistoryPage) => {
      // Simulate the host's verified result, using the real signed vector.
      expect(page.recordsHex).toEqual(
        remote.recordsHex.slice(page.startIndex, page.checkpoint.length)
      );
      local = roleLedger(page.checkpoint.length as 2 | 3 | 4);
      return local.status;
    },
  });
  f.port.history = async (input) => {
    requests.push(input.after!);
    if (hold) return hold;
    return page();
  };
  const page = (): E2eeWorkspaceHistoryPage => ({
    workspaceId,
    genesisHash: vector.anchor,
    checkpoint: { length: remote.status.length, headHash: remote.status.headHash },
    startIndex: local.status.length,
    recordsHex: remote.recordsHex.slice(local.status.length),
    nextCursor: null,
    position: remote.status.position!,
  });
  f.port.subscribeLedgerHead = (_input, listener, onError) => {
    changed = listener;
    failed = onError;
    subscribed = true;
    return () => {
      subscribed = false;
    };
  };
  const notify = (length: 2 | 3 | 4) => {
    remote = roleLedger(length);
    changed({
      workspaceId,
      genesisHash: vector.anchor,
      checkpoint: { length, headHash: remote.status.headHash },
    });
  };
  return {
    ...f,
    requests,
    notify,
    page,
    fail: () => failed(new Error('offline')),
    hold: (value: typeof hold) => {
      hold = value;
    },
    subscribed: () => subscribed,
    local: () => local,
    nativeAdvance: (length: 2 | 3 | 4) => {
      local = roleLedger(length);
    },
  };
}

it('publishes a native-ingested hint without fetching or ingesting the same suffix again', async () => {
  const f = liveLedgerPort();
  const ingest = vi.spyOn(f.port.runtime!, 'ingestLedgerRecords');
  const Component = Route.options.component as () => ReturnType<typeof createElement>;
  try {
    await act(async () => root.render(createElement(Component)));
    const before = ingest.mock.calls.length;
    f.nativeAdvance(3);
    await act(async () => f.notify(3));
    expect(renderedRoles()).toBe('member,owner');
    expect(f.requests).toHaveLength(1);
    expect(ingest.mock.calls).toHaveLength(before);
    await act(async () => f.notify(2));
    expect(renderedRoles()).toBe('member,owner');
    expect(f.requests).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
    await act(async () => f.drain.resolve());
  }
});

it('updates remote ledger changes from suffixes, skips unchanged hints and unsubscribes on close', async () => {
  const f = liveLedgerPort();
  const Component = Route.options.component as () => ReturnType<typeof createElement>;
  try {
    await act(async () => root.render(createElement(Component)));
    expect(f.subscribed()).toBe(true);
    expect(renderedRoles()).toBe('owner');
    await act(async () => f.notify(2));
    expect(f.requests).toEqual([roleLedger(2).status.position]);
    await act(async () => f.notify(3));
    expect(renderedRoles()).toBe('member,owner');
    await act(async () => f.notify(3));
    expect(f.requests).toEqual([roleLedger(2).status.position, roleLedger(2).status.position]);
    expect(f.readers()).toBe(1);
    await act(async () => root.unmount());
    expect(f.subscribed()).toBe(false);
    await act(async () => f.notify(4));
    expect(f.local().status.length).toBe(3);
  } finally {
    await act(async () => root.unmount());
    await act(async () => f.drain.resolve());
  }
});

it('coalesces updates during a suffix read and catches the next head from the new position', async () => {
  const f = liveLedgerPort();
  const Component = Route.options.component as () => ReturnType<typeof createElement>;
  try {
    await act(async () => root.render(createElement(Component)));
    const pending = Promise.withResolvers<E2eeWorkspaceHistoryPage>();
    f.hold(pending.promise);
    await act(async () => f.notify(3));
    const second = f.page();
    await act(async () => {
      f.notify(4);
      f.notify(4);
    });
    expect(renderedRoles()).toBe('owner');
    expect(f.requests).toHaveLength(2);
    f.hold(undefined);
    await act(async () => pending.resolve(second));
    expect(renderedRoles()).toBe('admin,owner');
    expect(f.requests).toEqual([
      roleLedger(2).status.position,
      roleLedger(2).status.position,
      roleLedger(3).status.position,
    ]);
    expect(f.readers()).toBe(1);
  } finally {
    await act(async () => root.unmount());
    await act(async () => f.drain.resolve());
  }
});

it('keeps verified evidence usable on subscription failure and discards a read after unmount', async () => {
  const f = liveLedgerPort();
  const Component = Route.options.component as () => ReturnType<typeof createElement>;
  try {
    await act(async () => root.render(createElement(Component)));
    await act(async () => f.fail());
    expect(renderedRoles()).toBe('owner');
    expect(fixture.management).toBeDefined();
    const pending = Promise.withResolvers<E2eeWorkspaceHistoryPage>();
    f.hold(pending.promise);
    await act(async () => f.notify(3));
    const page = f.page();
    await act(async () => root.unmount());
    expect(f.subscribed()).toBe(false);
    await act(async () => pending.resolve(page));
    expect(f.local().status.length).toBe(2);
  } finally {
    await act(async () => root.unmount());
    await act(async () => f.drain.resolve());
  }
});

it('never publishes an invalid ledger export received after a live hint', async () => {
  const f = liveLedgerPort();
  const runtime = f.port.runtime!;
  const read = runtime.ledgerView;
  runtime.ledgerView = async (id) => {
    const view = await read(id);
    return view.status.length === 2 ? view : { ...view, stateHex: '00' };
  };
  const Component = Route.options.component as () => ReturnType<typeof createElement>;
  try {
    await act(async () => root.render(createElement(Component)));
    const checkpoint = readObservedLedgerTip(localStorage, 'account', workspaceId);
    await act(async () => f.notify(3));
    expect(renderedRoles()).toBe('owner');
    expect(fixture.management).toBeUndefined();
    expect(container.querySelector('[data-control-state]')?.textContent).toBe('failed');
    expect(readObservedLedgerTip(localStorage, 'account', workspaceId)).toEqual(checkpoint);
    expect(f.readers()).toBe(1);
  } finally {
    await act(async () => root.unmount());
    await act(async () => f.drain.resolve());
  }
});

it('publishes admitted members immediately without retiring the control reader', async () => {
  const f = roleChangePort(2);
  fixture.realTeam = true;
  let admitted = false;
  const approved = roleLedger(3);
  f.port.memberProfiles = async () => ({
    workspaceId,
    profiles: admitted
      ? [{ cryptoUserId: '02'.repeat(32), name: 'Admitted profile', image: null }]
      : [],
  });
  Object.assign(f.port.runtime!, {
    createMemberInvitation: async () => {
      throw new Error('unused');
    },
    memberJoinRequests: async () => ({
      items: admitted
        ? []
        : [
            {
              workspaceId,
              requestId: '0b'.repeat(16),
              source: 'link',
              state: 'pending',
              applicantName: 'New member',
              signingPublicKey: '44'.repeat(32),
              keyPackageHex: keyPackage.keyPackageHex,
            },
          ],
      invitations: [],
      hasMore: false,
      seatPreview: { status: 'not_billed', reason: 'free' },
    }),
    approveMemberJoin: async () => {
      admitted = true;
      return { admitted: true, keyPending: true };
    },
    ledgerView: async () => (admitted ? approved : roleLedger(2)),
    rejectMemberJoin: async () => ({ state: 'rejected' }),
    revokeMemberInvitation: async () => ({ revoked: true }),
  });
  const Component = Route.options.component as () => ReturnType<typeof createElement>;
  try {
    await act(async () => root.render(createElement(Component)));
    expect(renderedRoles()).toBe('owner');
    const press = (testId: string) =>
      act(async () =>
        document.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)!.click()
      );
    await press('e2ee-join-review');
    await press('e2ee-join-approve');
    expect(renderedRoles()).toBe('member,owner');
    expect(container.textContent).toContain('Admitted profile');
    expect(container.querySelector('[data-testid="e2ee-join-request"]')).toBeNull();
    expect(f.readers()).toBe(1);
  } finally {
    await act(async () => root.unmount());
    await act(async () => f.drain.resolve());
  }
});

it('keeps the control reader available after a verified role change', async () => {
  const f = roleChangePort();
  const Component = Route.options.component as () => ReturnType<typeof createElement>;
  try {
    await act(async () => root.render(createElement(Component)));
    expect(renderedRoles()).toBe('member,owner');
    expect(f.readers()).toBe(1);
    await act(async () => fixture.management!.setRole('0b'.repeat(16), 'admin'));
    // This is the native reader gate used by the passive ledgerView immediately after success.
    await expect(fixture.port.runtime!.ledgerView(workspaceId)).resolves.toEqual(f.promoted);
    expect(f.readers()).toBe(1);
    expect(renderedRoles()).toBe('admin,owner');
  } finally {
    await act(async () => root.unmount());
    await act(async () => f.drain.resolve());
  }
});

it.each(['unavailable', 'invalid-state'] as const)(
  'blocks management when the post-role ledger is %s',
  async (fault) => {
    const f = roleChangePort();
    const runtime = f.port.runtime!;
    const read = runtime.ledgerView;
    let rejectRead = false;
    runtime.ledgerView = async (id) => {
      const view = await read(id);
      if (!rejectRead) return view;
      if (fault === 'unavailable') throw new Error('synthetic read failure');
      return { ...view, stateHex: '00' };
    };
    const Component = Route.options.component as () => ReturnType<typeof createElement>;
    try {
      await act(async () => root.render(createElement(Component)));
      const checkpoint = readObservedLedgerTip(localStorage, 'account', workspaceId);
      expect(checkpoint?.length).toBe(3);
      rejectRead = true;
      await act(async () => {
        await expect(fixture.management!.setRole('0b'.repeat(16), 'admin')).rejects.toThrow(
          'e2ee_management_refresh_unconfirmed'
        );
      });
      expect(f.readers()).toBe(1);
      expect(container.querySelector('[data-control-state]')?.textContent).toBe('failed');
      expect(fixture.management).toBeUndefined();
      expect(renderedRoles()).toBe('member,owner');
      expect(readObservedLedgerTip(localStorage, 'account', workspaceId)).toEqual(checkpoint);
    } finally {
      await act(async () => root.unmount());
      await act(async () => f.drain.resolve());
    }
  }
);

it.each(['same-owner', 'account-change', 'workspace-change'] as const)(
  'publishes the verified post-role view only for its live reader (%s)',
  async (change) => {
    const f = roleChangePort();
    const runtime = f.port.runtime!;
    const read = runtime.ledgerView;
    const exported = Promise.withResolvers<E2eeRuntimeLedgerView>();
    const reading = Promise.withResolvers<void>();
    let pause = false;
    runtime.ledgerView = async (id) => {
      const view = await read(id);
      if (pause) {
        pause = false;
        reading.resolve();
        return exported.promise;
      }
      return view;
    };
    const Component = Route.options.component as () => ReturnType<typeof createElement>;
    try {
      await act(async () => root.render(createElement(Component)));
      pause = true;
      let action!: Promise<void>;
      await act(async () => {
        action = fixture.management!.setRole('0b'.repeat(16), 'admin');
        await reading.promise;
      });
      expect(f.readers()).toBe(1);
      expect(renderedRoles()).toBe('member,owner');
      expect(fixture.management).toBeDefined();
      if (change !== 'same-owner') {
        // A new route binding has its own reader and ledger, while the old read is pending.
        if (change === 'account-change') fixture.session.user.id = 'other-account';
        else fixture.workspaceId = 'other-workspace';
        f.drain.resolve();
        runtime.ledgerView = async () => ({
          ...roleLedger(3),
          status: { ...roleLedger(3).status, workspaceId: fixture.workspaceId },
        });
        await act(async () => root.render(createElement(Component)));
      }
      await act(async () => {
        exported.resolve(f.promoted);
        await action;
      });
      expect(renderedRoles()).toBe(change === 'same-owner' ? 'admin,owner' : 'member,owner');
      expect(f.readers()).toBe(1);
    } finally {
      await act(async () => root.unmount());
      await act(async () => f.drain.resolve());
    }
  }
);

it('inside Settings keeps the running workspace, never navigates and releases its reader', async () => {
  const cleared: unknown[] = [];
  const previousClear = fixture.clear;
  fixture.clear = (value: unknown) => {
    cleared.push(value);
  };
  const leases = new Set<string>();
  fixture.port = {
    deleteWorkspace: unexpectedE2eeWorkspaceOperation,
    create: async () => {
      throw new Error('unused');
    },
    describe: async () => ({
      workspaceId,
      contentMode: 'e2ee',
      contentModeVersion: 1,
      genesisHash,
      cryptoOrgId: genesisHash,
      activation: 'control-only',
    }),
    history: async () => ({
      workspaceId,
      genesisHash,
      checkpoint: { headHash: genesisHash, length: 1 },
      startIndex: 1,
      recordsHex: [],
      position: local.status.position!,
      nextCursor: null,
    }),
    runtime: {
      account: async () => ({ userId: 'account', source: 'offline' }),
      recordCreated: async () => {},
      open: async (id) => {
        leases.add(id);
        return local.status;
      },
      close: async (id) => {
        leases.delete(id);
      },
      readIdentity: async () => ({ workspaceId, genesisHash }),
      status: async () => local.status,
      ledgerView: async () => local,
      ingestLedgerRecords: async () => local.status,
    },
  };
  try {
    await act(async () => {
      root.render(createElement(E2eeWorkspaceConsole, { workspaceId, presentation: 'encryption' }));
    });
    for (let tick = 0; tick < 10; tick++) await act(async () => {});
    expect(container.textContent).toContain('1');
    expect(leases.has(workspaceId)).toBe(true);
    // Settings sits over an open workspace: it must not clear that context.
    expect(cleared).toEqual([]);
    expect(fixture.navigation).toEqual([]);
    await act(async () => root.render(createElement('div')));
    for (let tick = 0; tick < 10; tick++) await act(async () => {});
    expect(leases.size).toBe(0);
  } finally {
    fixture.clear = previousClear;
  }
});

it('adds a phone from the Encryption page and stays in Settings', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(NOW);
  try {
    const host = approverHost();
    fixture.port = displayPort(async () => [] as never);
    fixture.port.runtime = {
      ...host.runtime,
      account: async () => ({ userId: 'account', source: 'offline' }),
      recordCreated: async () => {},
      open: async () => local.status,
      close: async () => {},
      readIdentity: async () => ({ workspaceId, genesisHash }),
      status: async () => local.status,
      ledgerView: async () => local,
      ingestLedgerRecords: async () => local.status,
    };
    const settle = async () => {
      for (let tick = 0; tick < 10; tick++) await act(async () => {});
    };
    const click = async (id: string) => {
      const button = document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
      if (!button) throw new Error(`missing ${id}`);
      await act(async () => button.click());
      await settle();
    };
    await act(async () =>
      root.render(
        createElement(
          ForceDesktopLayoutProvider,
          null,
          // The app mounts one inbox around every page; the card only starts it.
          createElement(
            E2eeAutomaticPairingInbox,
            { runtime: fixture.port!.runtime, opens: [{ workspaceId, name: 'Protected' }] },
            createElement(E2eeWorkspaceConsole, { workspaceId, presentation: 'encryption' })
          )
        )
      )
    );
    await settle();
    await click('e2ee-add-phone');
    await click('e2ee-add-phone-has-lody');
    await act(async () => vi.advanceTimersByTime(3000));
    await settle();
    expect(host.approved).toEqual([]);
    await click('e2ee-add-phone-allow');
    expect(host.approved).toEqual([['w1', 'w2']]);
    expect(fixture.navigation).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  { blocked: false, tab: undefined, target: 'encryption' },
  { blocked: false, tab: 'recovery', target: 'encryption', section: 'recovery' },
  { blocked: false, tab: 'members', target: 'people' },
  // The workspace itself sent the person here: going back would loop.
  { blocked: true, tab: undefined, target: null },
  // Waiting for the newest key, it still opens with an older one; with none it does not.
  { blocked: false, tab: undefined, target: 'encryption', keys: { writeEpoch: 0 } },
  { blocked: false, tab: undefined, target: null, keys: { writeEpoch: null } },
] as const)(
  'sends a workspace that opens from the full-screen page to its settings ($tab, blocked: $blocked, $keys)',
  async ({ blocked, tab, target, ...rest }) => {
    fixture.workspaces = {
      status: 'ready',
      activeWorkspaceId: workspaceId,
      workspaces: [{ id: workspaceId, slug: 'protected-home', name: 'Protected', role: 'member' }],
    };
    fixture.port = displayPort(async () => [] as never);
    const status = {
      ...local.status,
      hasDeviceCredential: true,
      ...('keys' in rest ? { hasCurrentKey: false, ...rest.keys } : {}),
    };
    fixture.port.runtime = {
      open: async () => status,
      status: async () => status,
      ledgerView: async () => ({ ...local, status }),
      ingestLedgerRecords: async () => status,
      recordCreated: async () => {},
      close: async () => {},
    } as unknown as NonNullable<PlatformE2eeWorkspaces['runtime']>;
    await act(async () =>
      root.render(
        createElement(E2eeWorkspaceConsole, {
          workspaceId,
          presentation: 'page',
          blocked,
          ...(tab ? { initialTab: tab } : {}),
        })
      )
    );
    for (let tick = 0; tick < 10; tick++) await act(async () => {});
    expect(container.querySelector('[data-control-state]')?.textContent).toBe('1');
    expect(fixture.navigation).toMatchObject(
      target
        ? [
            {
              to: `/$workspaceName/settings/${target}`,
              params: { workspaceName: 'protected-home' },
              ...('section' in rest ? { search: { section: rest.section } } : {}),
            },
          ]
        : []
    );
  }
);

it('renders automatic pairing before public describe/history settle and retries an empty mailbox after joining', async () => {
  vi.useFakeTimers();
  try {
    fixture.session.user.id = 'account-instant-fast';
    fixture.workspaces = {
      status: 'ready',
      activeWorkspaceId: workspaceId,
      workspaces: [{ id: workspaceId, slug: 'protected-home', name: 'Protected', role: 'member' }],
    };
    const neverDescribe = new Promise<never>(() => {});
    let joined = false;
    let keyInstalled = false;
    let refreshCount = 0;
    const status = () => ({
      ...local.status,
      hasCurrentKey: keyInstalled,
      writeEpoch: keyInstalled ? 0 : null,
      hasDeviceCredential: true,
    });
    fixture.port = {
      deleteWorkspace: unexpectedE2eeWorkspaceOperation,
      create: async () => {
        throw new Error('unused');
      },
      describe: () => neverDescribe,
      history: () => neverDescribe,
      runtime: {
        open: async () => {
          if (!joined)
            throw new Error(
              "Error invoking remote method 'e2ee.open': Error: e2ee_missing-binding"
            );
          return status();
        },
        close: async () => {},
        status: async () => status(),
        ledgerView: async () => ({ ...local, status: status() }),
        ingestLedgerRecords: async () => status(),
        recordCreated: async () => {
          throw new PersonalHostError({ code: 'unsupported' });
        },
        startAutomaticPairing: async () => ({
          id: 'auto-1',
          workspaceId,
          workspaceName: 'Protected',
          deviceName: 'Phone',
          pairingString: null,
          expiresAt: Date.now() + 600_000,
          phase: 'preparing',
        }),
        automaticPairingState: async () => null,
        refresh: async (_id: string, options?: { keyMode?: string }) => {
          if (options?.keyMode !== 'receive' && options?.keyMode !== 'full')
            throw new Error('expected a key round');
          refreshCount += 1;
          // First mailbox check arrives 100ms before desktop finishes uploading the key; second succeeds.
          if (refreshCount >= 2) keyInstalled = true;
          return status();
        },
      },
    } as unknown as PlatformE2eeWorkspaces;

    const Component = Route.options.component as () => ReturnType<typeof createElement>;
    await act(async () => root.render(createElement(Component)));
    await act(async () => {});
    // Automatic pairing UI renders immediately even though describe() & history() have not settled!
    expect(container.querySelector('[data-testid="e2ee-open-here"]')).not.toBeNull();

    // Now simulate a join where the mailbox key arrives on the 2nd check (after 300ms retry).
    fixture.port.runtime!.automaticPairingState = async () => {
      joined = true;
      return {
        id: 'auto-1',
        workspaceId,
        workspaceName: 'Protected',
        deviceName: 'Phone',
        pairingString: null,
        expiresAt: Date.now() + 600_000,
        phase: 'joined',
      };
    };
    fixture.port.describe = displayPort(async () => [] as never).describe;
    fixture.port.history = displayPort(async () => [] as never).history;
    await act(async () => root.render(createElement('div')));
    await act(async () => root.render(createElement(Component)));
    await act(async () => {});
    await act(async () => {});
    expect(refreshCount).toBe(1);
    expect(fixture.navigation).toEqual([]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(350);
    });
    await act(async () => {});
    expect(refreshCount).toBe(2);
    expect(fixture.navigation).toEqual([
      { to: '/$workspaceName/chat', params: { workspaceName: 'protected-home' } },
    ]);
  } finally {
    vi.useRealTimers();
  }
});
