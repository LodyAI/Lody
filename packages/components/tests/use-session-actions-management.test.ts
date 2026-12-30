import { createSessionControlPlaneMirror } from '@lody/shared/session-control-plane';
// @vitest-environment jsdom
import { cloudOperations } from '../src/lib/cloud-api-operations';
import { buildVisibleMachineIndex } from '../src/lib/visible-machine-index';
import { statusViewSessionFromMeta } from '../src/lib/status-view-state';
import { sessionHasUnreadMessages } from '../src/lib/session-read-receipt';
import { useVisibleSessionMetas } from '../src/hooks/use-visible-session-metas';
import { machineMetaCacheAtom } from '../src/atoms/doc-meta';
import { userAtom } from '../src/atoms';
import { workspaceContentModeAtom } from '../src/atoms/workspace-content-mode';
import {
  createSessionSendResources,
  type SessionSendResources,
} from '../src/lib/session-send-resources';
import {
  createPendingSessionSends,
  type PendingSessionSend,
  type PendingSessionSends,
} from '../src/lib/session-pending-sends';
import { deliverUserTurn, writeUserTurn } from '../src/lib/session-send-delivery';
import { finalizePreparedSend } from '../src/lib/session-attachment-preparation';
import type { SessionAttachmentDraft } from '../src/lib/session-attachment-draft';
import { applyHistoryAction } from '../../shared/src/session-data/history-actions';
import type { HistoryAction, SessionEntry } from '@lody/shared/session-data';

import { act, createElement, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { Toast } from '@lody/ui';
import { toastManager } from '../src/lib/toast';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LoroRepo } from 'loro-repo';
import { createDirectWorkspaceWriter } from '../src/providers/workspace-writer-impl';
import { LoroDoc } from 'loro-crdt';
import {
  FREE_SESSION_LIMIT_PER_WORKSPACE,
  SESSION_DOC_PREFIX,
  getMachineRoomId,
  CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
  getSessionRoomId,
  isPinOrderKey,
  FractionalIndex,
  getSessionCancelRequestMarker,
  isLoroRepoDocDeleted,
  machineFlockKeys,
  type LocalProjectId,
  openSessionArchiveTargetIndex,
  readSessionOperationTargets,
  isSessionCollaborationStopped,
  type MachineId,
  type SessionHistory,
  type SessionId,
  type SessionMeta,
  type SessionToCreate,
  type WorkspaceId,
  readSessionBotKind,
} from '@lody/shared';
import {
  CLOUD_PLATFORM_CAPABILITIES,
  createStaticStore,
  createStore as createPlatformStore,
  type PlatformSessionState,
  type CloudApi,
  type PlatformProvider,
} from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';

const visibilityIndexOverride = vi.hoisted(() => ({ current: null as unknown }));
vi.mock('../src/hooks/use-visible-machine-metas', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/hooks/use-visible-machine-metas')>();
  return {
    ...actual,
    useVisibleMachineMetas: (...args: Parameters<typeof actual.useVisibleMachineMetas>) =>
      visibilityIndexOverride.current ?? actual.useVisibleMachineMetas(...args),
  };
});
function VisibilityProbe({
  onReady,
}: {
  onReady: (value: ReturnType<typeof useVisibleSessionMetas>) => void;
}) {
  const value = useVisibleSessionMetas();
  useEffect(() => onReady(value), [onReady, value]);
  return null;
}

const { sendIpcMock } = vi.hoisted(() => ({ sendIpcMock: vi.fn() }));

vi.mock('@/lib/auth-bootstrap', () => ({
  readBootstrappedCurrentUser: () => null,
  readStoredAuthToken: () => null,
}));

vi.mock('../src/lib/electron-ipc-client', () => ({
  sendIpc: sendIpcMock,
}));

const recordMyWorkspaceDailyActiveUser = vi.fn(async () => ({}));
const requestAuthRecovery = vi.fn();
const convexAuthState = { isAuthenticated: true };
const billingEntitlementState = {
  effectivePlanTier: 'plus' as 'free' | 'plus',
  checkoutPending: false,
};

// useSessionActions now consumes the platform seam, so the harness must make
// its cloud dependencies explicit. Rejected: teaching usePlatform() a test-only
// implicit default, which would hide missing production assembly as well.
const testCloudApi = {
  useQuery: (operation, args) =>
    args !== 'skip' && operation.name.startsWith('billing:') ? billingEntitlementState : undefined,
  useMutation: () => recordMyWorkspaceDailyActiveUser,
  useAction: () => vi.fn(async () => undefined),
} as CloudApi;
const testPlatform: PlatformProvider = {
  kind: 'cloud',
  identity: {
    session: createStaticStore({ status: 'unauthenticated' }),
    signOut: () => Promise.resolve(),
  },
  workspaces: {
    state: createStaticStore({
      status: 'ready',
      workspaces: [],
      activeWorkspaceId: null,
    }),
    setActive: () => Promise.resolve(),
  },
  capabilities: CLOUD_PLATFORM_CAPABILITIES,
  cloudApi: testCloudApi,
  sync: { mode: 'cloud' },
};

vi.mock('convex/react', () => ({
  useMutation: vi.fn(() => recordMyWorkspaceDailyActiveUser),
  useQueries: vi.fn(() => ({
    query: billingEntitlementState,
  })),
}));

vi.mock('../src/hooks/use-authenticated-convex', () => ({
  useAuthenticatedConvex: () => ({
    isAuthenticated: convexAuthState.isAuthenticated,
    requestAuthRecovery,
  }),
}));

import { runtimeAtom, type WorkspaceRuntime } from '../src/atoms/runtime';
import { lodyPresenceNowMsAtom, lodyPresenceStatesAtom } from '../src/atoms/presence';
import { registerActiveStatusViewStateSource } from '../src/atoms/status-view-state';
import {
  SessionSubConversationConfirmationDialog,
  useArchiveSessionWithConfirmation,
  useMoveToFocusWithConfirmation,
  useSettleSessionWithConfirmation,
  useSnoozeSessionWithConfirmation,
  type SubConversationAction,
} from '../src/components/sessions/session-sub-conversation-confirmation';
import { initI18n } from '../src/i18n';
import {
  docMetaCacheReadyAtom,
  docMetaCacheScopeAtom,
  sessionMetaCacheAtom,
} from '../src/atoms/doc-meta';
import {
  editSessionRunConfigDraftAtom,
  registerSessionRunConfigDraftLeaseAtom,
  sessionRunConfigDraftsAtom,
  setSessionRunConfigDraftAccountAtom,
} from '../src/atoms/session-run-config-drafts';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } from '../src/atoms/workspace-context';
import {
  developerModeEnabledAtom,
  experimentalFeaturesEnabledAtom,
  roostHistoryExperimentEnabledAtom,
} from '../src/atoms/settings';
import {
  ArchivedInputCleanupPendingError,
  SessionCreateBillingError,
  useSessionActions,
  type SessionActions,
} from '../src/hooks/use-session-actions';
import { buildResendInputBlocks } from '../src/lib/undelivered-user-turn';
import {
  createDeferred,
  editRunConfigDraft,
  sessionDataOver,
  imageDraft,
  uploadedImage,
  whenPendingSends,
  whenSessionDrained,
  whenAborted,
  createContainmentSessions,
  createSessionMetaRepo,
} from './use-session-actions-test-helpers';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

type ConfirmedAction = (sessionId: SessionId, options?: { confirm?: boolean }) => Promise<boolean>;

const SNOOZE_UNTIL = 1_800_000_000_000;

function ConfirmedActionProbe({
  action,
  onReady,
}: {
  action: SubConversationAction;
  onReady: (confirmed: ConfirmedAction) => void;
}) {
  const { archiveSession, settleSession, snoozeSession, moveSessionToFocus } = useSessionActions();
  const archive = useArchiveSessionWithConfirmation(archiveSession);
  const settle = useSettleSessionWithConfirmation(settleSession);
  const snooze = useSnoozeSessionWithConfirmation(snoozeSession);
  const focus = useMoveToFocusWithConfirmation(moveSessionToFocus);
  const confirmed: ConfirmedAction =
    action === 'archive'
      ? archive
      : action === 'settle'
        ? settle
        : action === 'snooze'
          ? (sessionId) => snooze(sessionId, SNOOZE_UNTIL)
          : focus;
  useEffect(() => {
    onReady(confirmed);
  }, [confirmed, onReady]);
  return createElement(SessionSubConversationConfirmationDialog);
}

function ActionsProbe({ onReady }: { onReady: (actions: SessionActions) => void }) {
  const actions = useSessionActions();
  useEffect(() => {
    onReady(actions);
  }, [actions, onReady]);
  return null;
}

const sendResourceOwners = new Set<SessionSendResources>();
const pendingSendOwners = new Set<PendingSessionSends>();

/**
 * One attachment preparation held by the fake `prepare` port. The test settles
 * it explicitly; by default an abort rejects it, like the production port.
 */
type HeldPreparation = {
  send: PendingSessionSend;
  signal: AbortSignal;
  /** Resolve with every attachment ready (a synthetic uploaded image). */
  finish(): void;
  fail(message?: string): void;
};
const heldPreparations: HeldPreparation[] = [];
/** Sessions whose held preparations ignore cancellation until the test settles them. */
const preparationsIgnoringAbort = new Set<string>();

function holdPreparation(send: PendingSessionSend, signal: AbortSignal) {
  return new Promise<Pick<PendingSessionSend, 'entry' | 'queue' | 'attachments'>>(
    (resolve, reject) => {
      heldPreparations.push({
        send,
        signal,
        finish: () =>
          resolve(
            finalizePreparedSend({
              ...send,
              attachments: send.attachments.map((attachment) =>
                attachment.ready ? attachment : { ...attachment, ready: uploadedImage(attachment) }
              ),
            })
          ),
        fail: (message = 'upload failed') => reject(new Error(message)),
      });
      if (!preparationsIgnoringAbort.has(send.sessionId))
        signal.addEventListener('abort', () =>
          reject(new DOMException('Attachment operation aborted', 'AbortError'))
        );
    }
  );
}

const createRuntime = (
  overrides: Partial<
    Pick<
      WorkspaceRuntime,
      | 'ensureDocStream'
      | 'repo'
      | 'workspaceId'
      | 'workspaceSlug'
      | 'writer'
      | 'readSessionOperationTargets'
    >
  >
): WorkspaceRuntime => {
  const repo =
    overrides.repo ??
    ({
      upsertDocMeta: vi.fn(async () => undefined),
      getDocMeta: vi.fn(async (roomId: string) => ({
        meta: {
          id: roomId.slice(SESSION_DOC_PREFIX.length),
          machineId: 'machine-1',
          protocolCapabilities: CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
        },
      })),
    } as unknown as WorkspaceRuntime['repo']);

  const sessionHistory: unknown[] = [];
  if (!repo.flush) Object.defineProperty(repo, 'flush', { value: async () => {} });

  // Default direct-mode writer: durable primitives delegate to the repo mock so
  // existing `repo.upsertDocMeta` / `repo.deleteDoc` assertions keep asserting
  // the authored write, and the session-turn/history appends push into the shared
  // history array the withSessionStore mock reads back. Override `writer` to test
  // intent mode.
  const repoAsAny = repo as unknown as {
    upsertDocMeta?: (...args: unknown[]) => Promise<void>;
    deleteDoc?: (...args: unknown[]) => Promise<void>;
    openFlockDoc?: (...args: unknown[]) => unknown;
  };
  const writer =
    overrides.writer ??
    ({
      modeForMachine: () => 'direct' as const,
      modeForSession: async () => 'direct' as const,
      upsertDocMeta: vi.fn(async (roomId: string, patch: Record<string, unknown>) => {
        await repoAsAny.upsertDocMeta?.(roomId, patch);
      }),
      startSession: vi.fn(
        async (
          _sessionId: string,
          _meta: Record<string, unknown>,
          entry: Record<string, unknown>
        ) => {
          sessionHistory.push(entry);
          return 'direct' as const;
        }
      ),
      deleteDoc: vi.fn(async (roomId: string) => {
        await repoAsAny.deleteDoc?.(roomId);
      }),
      flockRowPut: vi.fn(async () => undefined),
      flockRowDelete: vi.fn(async () => undefined),
      appendSessionTurn: vi.fn(async (_sessionId: string, entry: Record<string, unknown>) => {
        sessionHistory.push(entry);
        return 'direct' as const;
      }),
      appendSessionHistory: vi.fn(async (_sessionId: string, entry: Record<string, unknown>) => {
        sessionHistory.push(entry);
      }),
      enqueueSessionMessage: vi.fn(async () => undefined),
      removeSessionMessage: vi.fn(async () => undefined),
      updateSessionMessage: vi.fn(async () => undefined),
      reorderSessionMessages: vi.fn(async () => undefined),
    } as unknown as WorkspaceRuntime['writer']);

  const runtime = {
    accountId: 'user-1',
    workspaceSlug: overrides.workspaceSlug ?? 'workspace-slug',
    workspaceId: overrides.workspaceId ?? ('workspace-1' as WorkspaceId),
    repo,
    writer,
    readSessionOperationTargets:
      overrides.readSessionOperationTargets ??
      ((sessionId, operation) => readSessionOperationTargets(repo, sessionId, operation)),
    ...(!overrides.readSessionOperationTargets
      ? {
          openSessionArchiveTargetIndex: (options?: { yieldSlice?: () => Promise<void> }) =>
            openSessionArchiveTargetIndex(repo, options),
        }
      : {}),
    ensureDocStream: overrides.ensureDocStream ?? vi.fn(async () => undefined),
    releaseSessionStore: vi.fn(async () => undefined),
    // Best-effort fast paths default to a timeout; tests replace them.
    requestSessionDispatchTurn: vi.fn(async () => undefined),
    requestSessionSteer: vi.fn(async () => undefined),
    withSessionStore: vi.fn(async (_sessionId: unknown, fn: (store: unknown) => unknown) =>
      fn({
        getState: vi.fn(() => ({ history: sessionHistory })),
        sessionData: sessionDataOver(sessionHistory),
        setState: vi.fn((updater: (draft: { history: unknown[] }) => void) => {
          updater({ history: sessionHistory });
        }),
        waitUntilSynced: vi.fn(async () => undefined),
      })
    ),
  } as unknown as WorkspaceRuntime;
  const resources = createSessionSendResources({
    acquire: (sessionId) => runtime.withSessionStore(sessionId, (store) => store),
    releaseRef: () => {},
  });
  sendResourceOwners.add(resources);
  Object.defineProperty(runtime, 'sendResources', { value: resources });
  // The real in-memory queue with the real write/delivery; only attachment
  // preparation is held by the test.
  const pendingSends = createPendingSessionSends({
    prepare: (send, signal) => holdPreparation(send, signal),
    write: (send, signal) =>
      runtime.sendResources.run((owned) => writeUserTurn(runtime, send, owned), signal),
    deliver: (send) => deliverUserTurn(runtime, send),
  });
  pendingSendOwners.add(pendingSends);
  Object.defineProperty(runtime, 'pendingSends', { value: pendingSends });
  return runtime;
};

const createSessionPayload = (sessionId: SessionId): SessionToCreate =>
  ({
    sessionId,
    userId: 'user-1',
    machineId: 'machine-1',
    cliType: 'builtin',
    agentType: 'codex',
    agentConfigId: 'agent-1',
    env: {},
  }) as Parameters<typeof actions.createSession>[0];

describe('useSessionActions', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(() => {
    visibilityIndexOverride.current = null;
    heldPreparations.length = 0;
    preparationsIgnoringAbort.clear();
    recordMyWorkspaceDailyActiveUser.mockClear();
    requestAuthRecovery.mockClear();
    sendIpcMock.mockClear();
    convexAuthState.isAuthenticated = true;
    billingEntitlementState.effectivePlanTier = 'plus';
    billingEntitlementState.checkoutPending = false;
  });

  afterEach(async () => {
    for (const pending of pendingSendOwners) pending.dispose();
    pendingSendOwners.clear();
    await Promise.all([...sendResourceOwners].map((resources) => resources.dispose()));
    sendResourceOwners.clear();
    if (root) {
      await act(async () => {
        root?.unmount();
      });
    }
    root = undefined;
    container?.remove();
    container = undefined;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const renderActions = async (
    runtime: WorkspaceRuntime,
    options: {
      workspaceId?: WorkspaceId | null;
      workspaceSlug?: string | null;
      docMetaCacheReady?: boolean;
      sessionMetaCache?: Record<string, SessionMeta>;
      store?: ReturnType<typeof createStore>;
      identitySession?: PlatformProvider['identity']['session'];
      sessionAccess?: PlatformProvider['sessionAccess'];
      onVisibility?: (value: ReturnType<typeof useVisibleSessionMetas>) => void;
    } = {}
  ): Promise<SessionActions> => {
    const jotaiStore = options.store ?? createStore();
    const accountId = runtime.accountId ?? 'synthetic-session-account';
    if (
      !visibilityIndexOverride.current &&
      runtime.contentMode !== 'e2ee' &&
      !options.sessionAccess
    ) {
      const rows = runtime.repo.listDoc ? await runtime.repo.listDoc({}).catch(() => []) : [];
      const cached = Object.values(options.sessionMetaCache ?? {});
      const rawMachines = Object.values(jotaiStore.get(machineMetaCacheAtom));
      const ids = new Set<MachineId>([
        'machine-1' as MachineId,
        ...cached.map((meta) => meta.machineId),
        ...rows.flatMap((row) =>
          typeof row.meta.machineId === 'string' ? [row.meta.machineId as MachineId] : []
        ),
        ...rawMachines.map((row) => row.id),
      ]);
      const access = new Map(
        [...ids].map((machineId) => [
          machineId,
          { machineId, ownerUserId: accountId, sharedWithTeam: false, updatedAt: 1 },
        ])
      );
      const explicit = testCloudApi.useQuery(cloudOperations.machines.listVisibleMachines, {
        workspaceId: runtime.workspaceId,
      }) as
        | {
            machineId: MachineId;
            ownerUserId: string;
            sharedWithTeam: boolean;
            updatedAt: number;
          }[]
        | undefined;
      for (const row of explicit ?? []) access.set(row.machineId, row);
      for (const row of rawMachines)
        access.set(row.id, {
          machineId: row.id,
          ownerUserId: row.ownerUserId ?? accountId,
          sharedWithTeam: false,
          updatedAt: 1,
        });
      visibilityIndexOverride.current = {
        machines: new Map(),
        accessByMachineId: access,
        isLoading: false,
      };
      const read = runtime.repo.getDocMeta?.bind(runtime.repo);
      // Lifecycle-only fixtures previously omitted authority fields. Give those
      // synthetic documents an explicit owning machine; security fixtures retain
      // their real metadata and explicit visibility indexes.
      if (read)
        runtime.repo.getDocMeta = async (id) => {
          const row = await read(id);
          return row && Object.keys(row.meta).length > 0 && typeof row.meta.machineId !== 'string'
            ? {
                ...row,
                meta: {
                  id: id.slice(SESSION_DOC_PREFIX.length),
                  machineId: 'machine-1',
                  ...row.meta,
                },
              }
            : row;
        };
    }
    const ready = options.docMetaCacheReady ?? true;
    jotaiStore.set(runtimeAtom, runtime);
    jotaiStore.set(docMetaCacheScopeAtom, {
      runtime,
      workspaceId: options.workspaceId ?? runtime.workspaceId,
      workspaceSlug: options.workspaceSlug ?? runtime.workspaceSlug,
      ready,
    });
    jotaiStore.set(docMetaCacheReadyAtom, ready);
    jotaiStore.set(sessionMetaCacheAtom, options.sessionMetaCache ?? {});
    jotaiStore.set(currentWorkspaceIdAtom, options.workspaceId ?? ('workspace-1' as WorkspaceId));
    jotaiStore.set(currentWorkspaceSlugAtom, options.workspaceSlug ?? 'workspace-slug');
    jotaiStore.set(userAtom, { id: accountId } as never);
    jotaiStore.set(workspaceContentModeAtom, {
      accountId,
      workspaceId: options.workspaceId ?? 'workspace-1',
      workspaceSlug: options.workspaceSlug ?? 'workspace-slug',
      descriptor: {
        workspaceId: options.workspaceId ?? 'workspace-1',
        contentMode: runtime.contentMode ?? 'plaintext',
        contentModeVersion: 1,
      },
    });

    const workspaceId = options.workspaceId ?? ('workspace-1' as WorkspaceId);
    const platform: PlatformProvider = {
      ...testPlatform,
      workspaces:
        runtime.contentMode !== 'e2ee' && !options.sessionAccess
          ? {
              ...testPlatform.workspaces,
              state: createStaticStore({
                status: 'ready',
                activeWorkspaceId: workspaceId,
                workspaces: [
                  {
                    id: workspaceId,
                    name: 'Test Workspace',
                    slug: options.workspaceSlug ?? 'workspace-slug',
                    role: 'owner',
                  },
                ],
              }),
            }
          : testPlatform.workspaces,
      sessionAccess: options.sessionAccess,
      identity: {
        ...testPlatform.identity,
        session:
          options.identitySession ??
          createStaticStore({ status: 'authenticated', user: { id: accountId } }),
      },
    };
    let actions: SessionActions | null = null;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        createElement(
          PlatformContext.Provider,
          { value: platform },
          createElement(
            Provider,
            { store: jotaiStore },
            createElement(ActionsProbe, {
              onReady: (nextActions) => {
                actions = nextActions;
              },
            }),
            options.onVisibility
              ? createElement(VisibilityProbe, { onReady: options.onVisibility })
              : null
          )
        )
      );
    });

    if (!actions) {
      throw new Error('Session actions were not initialized');
    }
    return actions;
  };

  it('mints a fresh turn id when identical content is sent again (undelivered-turn resend)', async () => {
    const sessionId = 'session-resend-new-turn-id' as SessionId;
    const runtime = createRuntime({});
    const actions = await renderActions(runtime);

    // The undelivered entry's exact content, extracted the same way the
    // composer-area resend bar does it.
    const inputBlocks = buildResendInputBlocks({
      items: [{ type: 'text', text: 'same content' }],
      inputConfig: {
        prompt: 'same content',
        inputBlocks: [{ type: 'text', text: 'same content' }],
      },
    });
    const payload = {
      role: 'user',
      userId: 'user-1',
      items: [{ type: 'text', text: 'same content' }],
      timestamp: '2026-07-05T00:00:00.000Z',
      status: 'pending',
      read: false,
      finished: true,
      inputConfig: {
        inputBlocks,
        cliType: 'builtin',
        agentType: 'codex',
      },
    } as unknown as Parameters<SessionActions['addSessionHistory']>[1];

    const first = await actions.addSessionHistory(sessionId, payload);
    const second = await actions.addSessionHistory(sessionId, payload);

    // A resend rides the ordinary send path: identical content, brand-new id.
    expect(second.id).not.toBe(first.id);
    const resent = await runtime.withSessionStore(sessionId, (store) =>
      store.sessionData.history.readTurn(second.id)
    );
    expect(resent).toMatchObject({ state: 'ready', turn: { inputConfig: { inputBlocks } } });
  });

  it('selects Roost for new sessions with developer opt-in while experiments are off', async () => {
    const store = createStore();
    store.set(developerModeEnabledAtom, true);
    store.set(experimentalFeaturesEnabledAtom, false);
    store.set(roostHistoryExperimentEnabledAtom, true);
    const runtime = createRuntime({});
    const actions = await renderActions(runtime, { store });

    const result = await actions.createSession(
      createSessionPayload('session-roost-gated' as SessionId)
    );

    expect(result.sessionMeta.historyBackend).toBe('roost');
  });

  it.each([
    { developerMode: false, roostHistory: true },
    { developerMode: true, roostHistory: false },
  ])('keeps Loro when a developer gate is off: %j', async ({ developerMode, roostHistory }) => {
    const store = createStore();
    store.set(developerModeEnabledAtom, developerMode);
    store.set(experimentalFeaturesEnabledAtom, true);
    store.set(roostHistoryExperimentEnabledAtom, roostHistory);
    const runtime = createRuntime({});
    const actions = await renderActions(runtime, { store });

    const result = await actions.createSession(
      createSessionPayload('session-roost-developer-gate-off' as SessionId)
    );

    expect(result.sessionMeta.historyBackend).toBe('loro');
  });

  it.each([undefined, 0, 1, 2])(
    'gates encrypted Roost creation on e2eeRoostStreams capability %s (falling back to loro for pre-Streams daemons)',
    async (e2eeRoostStreamsVersion) => {
      const store = createStore();
      store.set(developerModeEnabledAtom, true);
      store.set(roostHistoryExperimentEnabledAtom, true);
      const metaRepo = createSessionMetaRepo([]);
      const payload = createSessionPayload('encrypted-roost' as SessionId);
      metaRepo.setMeta(getMachineRoomId(payload.machineId), {
        protocolCapabilities: {
          sessionHistory: 5,
          ...(e2eeRoostStreamsVersion === undefined
            ? {}
            : { e2eeRoostStreams: e2eeRoostStreamsVersion }),
        },
      });
      const runtime = Object.assign(createRuntime({ repo: metaRepo.repo }), {
        contentMode: 'e2ee' as const,
      });
      const actions = await renderActions(runtime, { store });
      const created = await actions.createSession(payload);
      const supported = e2eeRoostStreamsVersion !== undefined && e2eeRoostStreamsVersion >= 1;
      expect(created.sessionMeta.historyBackend).toBe(supported ? 'roost' : 'loro');
      if (!supported) {
        await expect(
          actions.createSession({ ...payload, historyBackend: 'roost' })
        ).rejects.toThrow();
      }
    }
  );

  it('keeps creating ordinary Loro sessions on targets without Roost capability', async () => {
    const store = createStore();
    store.set(developerModeEnabledAtom, true);
    store.set(experimentalFeaturesEnabledAtom, false);
    store.set(roostHistoryExperimentEnabledAtom, true);
    const metaRepo = createSessionMetaRepo([]);
    const runtime = createRuntime({ repo: metaRepo.repo });
    const actions = await renderActions(runtime, { store });
    const result = await actions.createSession(
      createSessionPayload('old-machine-session' as SessionId)
    );
    expect(result.sessionMeta.historyBackend).toBe('loro');
    expect(metaRepo.repo.upsertDocMeta).toHaveBeenCalledWith(
      getSessionRoomId(result.sessionId),
      expect.objectContaining({ historyBackend: 'loro' })
    );
  });

  it('rejects explicit Roost creation before metadata, history or warm-up on unsupported targets', async () => {
    const metaRepo = createSessionMetaRepo([]);
    const runtime = createRuntime({ repo: metaRepo.repo });
    const actions = await renderActions(runtime);
    const payload = {
      ...createSessionPayload('unsupported-roost-session' as SessionId),
      historyBackend: 'roost' as const,
    };
    await expect(actions.createSession(payload)).rejects.toThrow('Update the machine');
    await expect(
      actions.startSession(payload, {
        role: 'user',
        userId: 'user-1',
        timestamp: '2026-10-09T00:00:00.000Z',
        items: [{ type: 'text', text: 'hello' }],
        fileDiff: [],
        inputConfig: { inputBlocks: [{ type: 'text', text: 'hello' }] },
      } as never)
    ).rejects.toThrow('Update the machine');
    expect(metaRepo.repo.upsertDocMeta).not.toHaveBeenCalled();
    expect(runtime.ensureDocStream).not.toHaveBeenCalled();
  });

  it('keeps a local branch selector out of baseBranch until the target machine resolves it', async () => {
    const sessionId = 'session-local-selector' as SessionId;
    const metaRepo = createSessionMetaRepo([]);
    const runtime = createRuntime({ repo: metaRepo.repo });
    const actions = await renderActions(runtime);
    const selector = 'lody:branch:remote:origin:foo';

    await actions.startSession(
      {
        ...createSessionPayload(sessionId),
        project: {
          kind: 'local',
          localProjectId: 'project-1' as LocalProjectId,
          branch: selector,
          useWorktree: true,
        },
      },
      {
        role: 'user',
        userId: 'user-1',
        items: [{ type: 'text', text: 'hi' }],
        timestamp: '2026-07-18T00:00:00.000Z',
        status: 'pending',
        read: false,
        finished: true,
        inputConfig: {
          inputBlocks: [{ type: 'text', text: 'hi' }],
          agentType: 'codex',
        },
      } as unknown as Parameters<SessionActions['startSession']>[1]
    );

    const meta = metaRepo.getSession(sessionId)!;
    expect(meta).toMatchObject({ id: sessionId });
    expect(meta).not.toHaveProperty('baseBranch');
    expect(meta.project).toMatchObject({ branch: selector });
  });

  it('writes the coordinator marker with the first turn and leaves ordinary sessions unmarked', async () => {
    const metaRepo = createSessionMetaRepo([]);
    const runtime = createRuntime({ repo: metaRepo.repo });
    const actions = await renderActions(runtime);
    const coordinatorId = 'session-coordinator' as SessionId;
    const ordinaryId = 'session-ordinary' as SessionId;

    const coordinator = await actions.startSession(
      { ...createSessionPayload(coordinatorId), bot: { version: 1 } },
      userInput('plan the release')
    );
    await actions.startSession(createSessionPayload(ordinaryId), userInput('fix the bug'));

    expect(metaRepo.getSession(coordinatorId)).toMatchObject({
      bot: { version: 1 },
      latestUserMsgId: coordinator.historyEntry.id,
    });
    expect(readSessionBotKind(metaRepo.getSession(coordinatorId))).toBe('v1');
    expect(metaRepo.getSession(ordinaryId)).not.toHaveProperty('bot');
  });

  it('derives default draft titles in startSession from authored inputBlocks without leaking Role/Config prefixes', async () => {
    const metaRepo = createSessionMetaRepo([]);
    const runtime = createRuntime({ repo: metaRepo.repo });
    const actions = await renderActions(runtime);
    const pathId = 'session-role-path' as SessionId;
    const attachmentOnlyId = 'session-role-attachment' as SessionId;
    const privateId = 'ps1_private-draft' as SessionId;

    await actions.startSession(createSessionPayload(pathId), {
      ...userInput('/tmp/handoff.md\nFollow up'),
      inputConfig: {
        prompt: 'ROLE_INSTRUCTION\n\n/tmp/handoff.md\nFollow up',
        inputBlocks: [{ type: 'text', text: '/tmp/handoff.md\nFollow up' }],
        cliType: 'builtin',
        agentType: 'codex',
      },
    });
    await actions.startSession(
      createSessionPayload(attachmentOnlyId),
      {
        ...userInput(''),
        items: [],
        inputConfig: {
          prompt: 'ROLE_INSTRUCTION',
          inputBlocks: [],
          cliType: 'builtin',
          agentType: 'codex',
        },
      },
      [
        {
          id: 'att-1',
          kind: 'image',
          name: 'shot.png',
          mimeType: 'image/png',
          lastModified: 1,
          source: new Blob(['png'], { type: 'image/png' }),
        },
      ]
    );
    await actions.startSession(createSessionPayload(privateId), userInput('secret prompt'));

    expect(metaRepo.getSession(pathId)).toMatchObject({
      title: '/tmp/handoff.md',
      titleSource: 'draft',
    });
    expect(metaRepo.getSession(attachmentOnlyId)?.title).toBeUndefined();
    expect(metaRepo.getSession(privateId)?.title).toBeUndefined();
  });

  it('writes a Focus orderKey below every existing key so a new top-level session leads 进行中', async () => {
    const sessionId = 'session-focus-order' as SessionId;
    const metaRepo = createSessionMetaRepo([]);
    const runtime = createRuntime({ repo: metaRepo.repo });
    const keyed = {
      ...createSessionPayload('keyed-a' as SessionId),
      id: 'keyed-a',
      orderKey: 'a0',
    };
    const actions = await renderActions(runtime, {
      sessionMetaCache: { [getSessionRoomId('keyed-a' as SessionId)]: keyed as SessionMeta },
    });

    const result = await actions.createSession(createSessionPayload(sessionId));

    expect(isPinOrderKey(result.sessionMeta.orderKey)).toBe(true);
    expect(FractionalIndex.compare(result.sessionMeta.orderKey!, 'a0')).toBeLessThan(0);
    expect(metaRepo.getSession(sessionId)).toMatchObject({
      orderKey: result.sessionMeta.orderKey,
    });
  });

  it.each(['parentSessionId', 'openedBySessionId'] as const)(
    'leaves a session without orderKey when it is created under an opener (%s)',
    async (field) => {
      const openerId = 'opener-session' as SessionId;
      const sessionId = `child-via-${field}` as SessionId;
      const metaRepo = createSessionMetaRepo([existingSession(openerId)]);
      const runtime = createRuntime({ repo: metaRepo.repo });
      const openerMeta = {
        ...createSessionPayload(openerId),
        id: openerId,
        orderKey: 'a0',
      } as SessionMeta;
      const actions = await renderActions(runtime, {
        sessionMetaCache: { [getSessionRoomId(openerId)]: openerMeta },
      });

      const result = await actions.createSession({
        ...createSessionPayload(sessionId),
        [field]: openerId,
      } as SessionToCreate);

      expect(result.sessionMeta.orderKey).toBeUndefined();
      expect(metaRepo.getSession(sessionId)).not.toMatchObject({
        orderKey: expect.anything(),
      });
    }
  );
  const userInput = (text: string) =>
    ({
      role: 'user',
      userId: 'user-1',
      items: [{ type: 'text', text }],
      timestamp: '2026-09-29T00:00:00.000Z',
      status: 'pending',
      read: false,
      finished: true,
      inputConfig: {
        prompt: text,
        inputBlocks: [{ type: 'text', text }],
        cliType: 'builtin',
        agentType: 'codex',
      },
    }) as unknown as Parameters<SessionActions['addSessionHistory']>[1];

  const existingSession = (id: string) =>
    ({
      ...createSessionPayload(id as SessionId),
      id,
      createdAt: '2026-09-29T00:00:00.000Z',
    }) as unknown as SessionMeta;

  /** The fake store's history array (see `createRuntime`), shared by its sessions. */
  const readHistory = (runtime: WorkspaceRuntime, sessionId: SessionId) =>
    runtime.withSessionStore(
      sessionId,
      (store) => (store.getState() as unknown as { history: SessionHistory[] }).history
    );

  it('writes and activates a plain dispatch before resolving; a failed fast path is not a send failure', async () => {
    const sessionId = 'session-plain-dispatch' as SessionId;
    const metaRepo = createSessionMetaRepo([existingSession(sessionId)]);
    const runtime = createRuntime({ repo: metaRepo.repo }) as WorkspaceRuntime & {
      requestSessionDispatchTurn: WorkspaceRuntime['requestSessionDispatchTurn'];
    };
    runtime.requestSessionDispatchTurn = vi.fn(async () => {
      throw new Error('machine unreachable');
    }) as WorkspaceRuntime['requestSessionDispatchTurn'];
    const actions = await renderActions(runtime);

    const entry = await actions.addSessionHistory(sessionId, userInput('plain'), {
      dispatch: true,
    });

    expect((await readHistory(runtime, sessionId)).map((turn) => turn.id)).toEqual([entry.id]);
    expect(metaRepo.getSession(sessionId)?.latestUserMsgId).toBe(entry.id);
    expect(runtime.pendingSends?.getSnapshot()).toEqual([]);
    await expect(actions.requestSessionDispatch(sessionId, entry.id)).resolves.toBeUndefined();
    expect(metaRepo.getSession(sessionId)?.latestUserMsgId).toBe(entry.id);
  });

  it('holds a new conversation with an unready attachment in memory until it is prepared', async () => {
    const sessionId = 'session-held-creation' as SessionId;
    const metaRepo = createSessionMetaRepo([]);
    const runtime = createRuntime({ repo: metaRepo.repo });
    const actions = await renderActions(runtime);

    const result = await actions.startSession(
      createSessionPayload(sessionId),
      userInput('look at this'),
      [imageDraft('att-creation')]
    );

    // Accepted, but nothing is in the synchronized documents yet.
    expect(await readHistory(runtime, sessionId)).toEqual([]);
    expect(metaRepo.getSession(sessionId)).toBeUndefined();
    expect(runtime.pendingSends?.hasPendingCreation(sessionId)).toBe(true);
    expect(heldPreparations).toHaveLength(1);

    heldPreparations[0].finish();
    await whenSessionDrained(runtime.pendingSends!, sessionId);
    expect(runtime.pendingSends?.getSnapshot()).toEqual([]);

    const [written] = await readHistory(runtime, sessionId);
    expect(written).toMatchObject({ id: result.historyEntry.id, role: 'user' });
    expect(written.inputConfig?.inputBlocks).toEqual([
      uploadedImage(imageDraft('att-creation')),
      { type: 'text', text: 'look at this' },
    ]);
    expect(metaRepo.getSession(sessionId)).toMatchObject({
      id: sessionId,
      machineId: 'machine-1',
      latestUserMsgId: result.historyEntry.id,
    });
  });

  it('keeps a conversation FIFO: a text send waits behind a preparing attachment send', async () => {
    const sessionId = 'session-held-fifo' as SessionId;
    const metaRepo = createSessionMetaRepo([existingSession(sessionId)]);
    const runtime = createRuntime({ repo: metaRepo.repo });
    const actions = await renderActions(runtime);

    const withImage = await actions.addSessionHistory(sessionId, userInput('first'), {
      dispatch: true,
      attachments: [imageDraft('att-fifo')],
    });
    const text = await actions.addSessionHistory(sessionId, userInput('second'), {
      dispatch: true,
    });

    expect(await readHistory(runtime, sessionId)).toEqual([]);
    expect(metaRepo.getSession(sessionId)?.latestUserMsgId).toBeUndefined();
    expect(runtime.pendingSends?.getSnapshot().map((send) => send.id)).toEqual([
      withImage.id,
      text.id,
    ]);
    // A dispatch request for a held turn is the queue's job, not the caller's.
    await expect(actions.requestSessionDispatch(sessionId, text.id)).resolves.toBeUndefined();
    expect(await readHistory(runtime, sessionId)).toEqual([]);

    heldPreparations[0].finish();
    await whenSessionDrained(runtime.pendingSends!, sessionId);
    expect(runtime.pendingSends?.getSnapshot()).toEqual([]);

    expect((await readHistory(runtime, sessionId)).map((turn) => turn.id)).toEqual([
      withImage.id,
      text.id,
    ]);
    expect(metaRepo.getSession(sessionId)?.latestUserMsgId).toBe(text.id);
  });

  it('turns a guide into a follow-up without sending the steer RPC when the machine is unreachable', async () => {
    const sessionId = 'session-guide-offline' as SessionId;
    const userTurnId = 'user-turn-guide-offline';
    const metaRepo = createSessionMetaRepo([
      { ...existingSession(sessionId), latestUserMsgId: 'older-turn' } as SessionMeta,
    ]);
    const runtime = createRuntime({ repo: metaRepo.repo }) as WorkspaceRuntime & {
      requestSessionSteer: WorkspaceRuntime['requestSessionSteer'];
    };
    runtime.isMachineRpcUnreachable = (machineId) => machineId === 'machine-1';
    // Sending it would reject this test's request.
    runtime.requestSessionSteer = vi.fn(async () => {
      throw new Error('steer RPC must not be sent');
    }) as WorkspaceRuntime['requestSessionSteer'];
    (await readHistory(runtime, sessionId)).push({
      ...(userInput('guide') as object),
      id: userTurnId,
      status: 'pending_apply',
    } as SessionHistory);
    const actions = await renderActions(runtime);

    await expect(
      actions.requestSessionSteer(sessionId, 'assistant:older', userTurnId)
    ).resolves.toBe(false);

    const [turn] = await readHistory(runtime, sessionId);
    expect(turn).toMatchObject({ id: userTurnId, status: 'pending' });
    expect(metaRepo.getSession(sessionId)?.latestUserMsgId).toBe(userTurnId);
  });

  it.each([
    ['no-active-turn', 'pending_apply', true],
    ['no-active-turn', 'pending', true],
    ['no-active-turn', 'seen', true],
    ['promotion-failed', 'pending_apply', true],
    ['promotion-failed', 'pending', true],
    ['promotion-failed', 'seen', true],
    ['no-active-turn', 'processing', false],
    ['promotion-failed', 'handled', false],
    ['promotion-failed', 'canceled', false],
    ['promotion-failed', 'failed', false],
    ['promotion-failed', 'removed', false],
    ['unsupported', 'pending_apply', true],
    ['unsupported', 'pending_apply', false, true],
    ['delivery-unknown', 'pending_apply', false],
    ['applied', 'pending_apply', false],
    ['no-active-turn', 'pending_apply', false, true],
    ['no-active-turn', 'pending', false, true],
    ['applied', 'canceled', false, true],
    ['applied', 'handled', false, true],
    ['promotion-failed', 'pending', false, true],
  ] as const)(
    'repairs steer dispatch for %s with history %s: %s',
    async (disposition, statusAfterRpc, repair, recoveryOwned?: boolean) => {
      const sessionId = 'session-steer-fallback' as SessionId;
      const userTurnId = 'user-turn-steer-fallback';
      const machineId = 'machine-1' as MachineId;
      const history = [
        {
          id: userTurnId,
          role: 'user',
          userId: 'user-1',
          timestamp: '2026-07-17T00:00:00.000Z',
          status: 'pending_apply',
          read: false,
          inputConfig: {
            prompt: 'continue as a new turn',
            inputBlocks: [{ type: 'text', text: 'continue as a new turn' }],
            cliType: 'builtin',
            agentType: 'codex',
          },
        },
      ];
      const state = { history };
      const setState = vi.fn((updater: (draft: typeof state) => void) => updater(state));
      const waitUntilSynced = vi.fn(async () => undefined);
      let meta = { machineId, latestUserMsgId: 'user-1' };
      const upsertDocMeta = vi.fn(async (_roomId, patch) => {
        meta = { ...meta, ...patch };
      });
      const requestSessionSteer = vi.fn(async () => {
        // History and activation travel independently: the CLI's status write
        // can reach the renderer while its metadata write failed.
        if (statusAfterRpc === 'removed') history.splice(0);
        else history[0].status = statusAfterRpc;
        return {
          type: 'session/steer_response' as const,
          sessionId,
          userTurnId,
          applied: disposition === 'applied',
          ...(recoveryOwned ? { recoveryOwned } : {}),
          disposition,
          ...(disposition === 'promotion-failed'
            ? { error: 'Injected activation write failure' }
            : {}),
        };
      });
      const requestSessionDispatchTurn = vi.fn(async () => ({
        type: 'session/dispatch-turn_response' as const,
        sessionId,
        userTurnId,
        accepted: true,
        disposition: 'accepted' as const,
      }));
      const runtime = createRuntime({
        repo: {
          getDocMeta: vi.fn(async () => ({ meta })),
          upsertDocMeta,
        } as unknown as WorkspaceRuntime['repo'],
      }) as WorkspaceRuntime & {
        withSessionStore: WorkspaceRuntime['withSessionStore'];
        requestSessionSteer: WorkspaceRuntime['requestSessionSteer'];
        requestSessionDispatchTurn: WorkspaceRuntime['requestSessionDispatchTurn'];
      };
      runtime.withSessionStore = vi.fn(
        async (_sessionId: unknown, fn: (store: unknown) => unknown) =>
          fn({
            getState: vi.fn(() => state),
            sessionData: sessionDataOver(state.history),
            setState,
            waitUntilSynced,
          })
      ) as unknown as WorkspaceRuntime['withSessionStore'];
      runtime.requestSessionSteer = requestSessionSteer as WorkspaceRuntime['requestSessionSteer'];
      runtime.requestSessionDispatchTurn =
        requestSessionDispatchTurn as WorkspaceRuntime['requestSessionDispatchTurn'];
      const actions = await renderActions(runtime);

      // Uncertain and daemon-owned outcomes resolve without a send failure;
      // only an applied guide reports true.
      await expect(
        actions.requestSessionSteer(sessionId, 'assistant:user-1', userTurnId, { machineId })
      ).resolves.toBe(disposition === 'applied');

      if (!repair) {
        // An applied guide still awaiting its verdict is recorded as running.
        const expectedStatus =
          statusAfterRpc === 'removed'
            ? undefined
            : disposition === 'applied' && statusAfterRpc === 'pending_apply'
              ? 'processing'
              : statusAfterRpc;
        expect(history[0]?.status).toBe(expectedStatus);
        expect(meta.latestUserMsgId).toBe('user-1');
        expect(requestSessionDispatchTurn).not.toHaveBeenCalled();
        return;
      }
      expect(history[0]).toMatchObject({ status: statusAfterRpc === 'seen' ? 'seen' : 'pending' });
      expect(meta.latestUserMsgId).toBe(userTurnId);
      expect(requestSessionDispatchTurn).toHaveBeenCalledWith(
        machineId,
        expect.objectContaining({ sessionId, userTurnId })
      );
      expect(upsertDocMeta).toHaveBeenCalledWith(
        getSessionRoomId(sessionId),
        expect.objectContaining({ latestUserMsgId: userTurnId })
      );
      expect(waitUntilSynced).toHaveBeenCalledOnce();
    }
  );

  it.each([
    [undefined, 'pending_apply'],
    [true, 'pending'],
    [true, 'pending_apply'],
  ] as const)(
    'never redispatches a stale-turn steer (daemon-owned: %s, history %s)',
    async (recoveryOwned, statusAfterRpc) => {
      const sessionId = 'session-steer-stale' as SessionId;
      const userTurnId = 'user-turn-steer-stale';
      const machineId = 'machine-1' as MachineId;
      const history = [
        {
          id: userTurnId,
          role: 'user',
          userId: 'user-1',
          timestamp: '2026-07-17T00:00:00.000Z',
          status: 'pending_apply',
          read: false,
          inputConfig: {
            prompt: 'stale guide',
            inputBlocks: [{ type: 'text', text: 'stale guide' }],
            cliType: 'builtin',
            agentType: 'codex',
          },
        },
      ];
      const setState = vi.fn();
      const requestSessionDispatchTurn = vi.fn();
      const runtime = createRuntime({}) as WorkspaceRuntime & {
        withSessionStore: WorkspaceRuntime['withSessionStore'];
        requestSessionSteer: WorkspaceRuntime['requestSessionSteer'];
        requestSessionDispatchTurn: WorkspaceRuntime['requestSessionDispatchTurn'];
      };
      runtime.withSessionStore = vi.fn(
        async (_sessionId: unknown, fn: (store: unknown) => unknown) =>
          fn({
            getState: vi.fn(() => ({ history })),
            sessionData: sessionDataOver(history),
            setState,
            waitUntilSynced: vi.fn(async () => undefined),
          })
      ) as unknown as WorkspaceRuntime['withSessionStore'];
      runtime.requestSessionSteer = vi.fn(async () => {
        // A daemon-owned rejection has already requeued the turn in history.
        history[0].status = statusAfterRpc;
        return {
          type: 'session/steer_response' as const,
          sessionId,
          userTurnId,
          applied: false,
          ...(recoveryOwned ? { recoveryOwned } : {}),
          disposition: 'stale-turn' as const,
        };
      }) as WorkspaceRuntime['requestSessionSteer'];
      runtime.requestSessionDispatchTurn =
        requestSessionDispatchTurn as WorkspaceRuntime['requestSessionDispatchTurn'];
      const actions = await renderActions(runtime);

      await expect(
        actions.requestSessionSteer(sessionId, 'assistant:user-1', userTurnId, { machineId })
      ).resolves.toBe(false);

      expect(history[0]).toMatchObject({ status: statusAfterRpc });
      expect(setState).not.toHaveBeenCalled();
      expect(requestSessionDispatchTurn).not.toHaveBeenCalled();
    }
  );

  it('closes only the selected tab while retaining all lifecycle and dispatch state', async () => {
    const tree = createContainmentSessions('close', false);
    const rootSession = {
      ...tree.rootSession,
      latestUserMsgId: 'turn-pending',
      status: { type: 'running' },
    } as SessionMeta;
    const metaRepo = createSessionMetaRepo([rootSession, ...tree.sessions.slice(1)]);
    const actions = await renderActions(createRuntime({ repo: metaRepo.repo }));
    await actions.setSessionTabClosed(rootSession.id, true);
    expect(metaRepo.getSession(rootSession.id)).toEqual({ ...rootSession, isTabClosed: true });
    expect(metaRepo.getSession(tree.tabSession.id)).toEqual(tree.tabSession);
    expect(metaRepo.getSession(tree.openedSession.id)).toEqual(tree.openedSession);
    await actions.setSessionTabClosed(rootSession.id, false);
    expect(metaRepo.getSession(rootSession.id)).toEqual({ ...rootSession, isTabClosed: false });
  });

  it('reopens a closed tab of an archived workspace without restoring it', async () => {
    const tree = createContainmentSessions('archived-reopen', true);
    const archivedRoot = { ...tree.rootSession, isTabClosed: true };
    const child = { ...tree.tabSession, isTabClosed: true };
    const metaRepo = createSessionMetaRepo([archivedRoot, child, tree.openedSession]);
    const actions = await renderActions(createRuntime({ repo: metaRepo.repo }), {
      sessionMetaCache: tree.sessionMetaCache,
    });
    await actions.setSessionTabClosed(archivedRoot.id, false);
    expect(metaRepo.getSession(archivedRoot.id)).toEqual({
      ...archivedRoot,
      isArchived: true,
      isTabClosed: false,
    });
    expect(metaRepo.getSession(child.id)).toEqual(child);
    expect(metaRepo.getSession(tree.openedSession.id)).toEqual(tree.openedSession);
  });

  it('rechecks settlement and tab activity before archiving each conversation in a section', async () => {
    const tree = createContainmentSessions('settled', false);
    const settledAt = Date.parse('2026-09-01T00:00:00Z');
    const root = { ...tree.rootSession, settledAt };
    const metaRepo = createSessionMetaRepo([root, ...tree.sessions.slice(1)]);
    const actions = await renderActions(createRuntime({ repo: metaRepo.repo }));
    const archive = () => actions.archiveSettledSession(root.id, settledAt);

    for (const change of [
      { isPinned: true },
      { settledAt: null },
      { settledAt: settledAt + 1 },
      { lastMessageAt: settledAt + 1 },
    ]) {
      metaRepo.setMeta(getSessionRoomId(root.id), { ...root, ...change });
      expect(await archive()).toBe(false);
      expect(metaRepo.getSession(root.id)).toEqual({ ...root, ...change });
      expect(metaRepo.getSession(tree.tabSession.id)).toEqual(tree.tabSession);
    }

    metaRepo.setMeta(getSessionRoomId(root.id), root);
    const activeTab = { ...tree.tabSession, lastMessageAt: settledAt + 1 };
    metaRepo.setMeta(getSessionRoomId(activeTab.id), activeTab);
    expect(await archive()).toBe(false);
    expect(metaRepo.getSession(root.id)).toEqual(root);
    expect(metaRepo.getSession(activeTab.id)).toEqual(activeTab);

    metaRepo.setMeta(getSessionRoomId(activeTab.id), tree.tabSession);
    expect(await archive()).toBe(true);
    expect(metaRepo.getSession(root.id)?.isArchived).toBe(true);
    expect(metaRepo.getSession(activeTab.id)?.isArchived).toBe(true);
    expect(metaRepo.getSession(tree.openedSession.id)).toEqual(tree.openedSession);
    expect(metaRepo.getSession(tree.openedFromTabSession.id)).toEqual(tree.openedFromTabSession);
  });

  it.each([false, true])('uses one Repo snapshot even when UI readiness is %s', async (ready) => {
    const tree = createContainmentSessions('snapshot', false);
    const unrelated = { ...tree.rootSession, id: 'unrelated' as SessionId };
    const hintOnly = {
      ...unrelated,
      id: 'hint-only' as SessionId,
      openedByRootSessionId: tree.rootSession.id,
    };
    const conflicting = {
      ...unrelated,
      id: 'conflicting' as SessionId,
      parentSessionId: unrelated.id,
      openedBySessionId: tree.rootSession.id,
    };
    const deleted = { ...tree.tabSession, id: 'deleted' as SessionId };
    const repo = await LoroRepo.create({});
    try {
      for (const session of [...tree.sessions, unrelated, hintOnly, conflicting, deleted]) {
        await repo.upsertDocMeta(getSessionRoomId(session.id), {
          ...session,
          id: 'stale-embedded-id',
          isTabClosed: true,
        });
      }
      await repo.deleteDoc(getSessionRoomId(deleted.id));
      const runtime = createRuntime({ repo });
      const actions = await renderActions(runtime, {
        docMetaCacheReady: ready,
        sessionMetaCache: { [getSessionRoomId(tree.rootSession.id)]: tree.rootSession },
      });
      await actions.archiveSession(tree.rootSession.id);
      for (const session of [tree.rootSession, tree.tabSession]) {
        expect((await repo.getDocMeta(getSessionRoomId(session.id)))?.meta).toMatchObject({
          isArchived: true,
          status: { type: 'idle' },
        });
      }
      for (const session of [
        tree.openedSession,
        tree.openedFromTabSession,
        unrelated,
        hintOnly,
        conflicting,
      ]) {
        expect((await repo.getDocMeta(getSessionRoomId(session.id)))?.meta.isArchived).toBe(false);
      }
      expect(isLoroRepoDocDeleted(await repo.getDocMeta(getSessionRoomId(deleted.id)))).toBe(true);
      await actions.restoreSession(tree.rootSession.id);
      expect((await repo.getDocMeta(getSessionRoomId(tree.rootSession.id)))?.meta).toMatchObject({
        isArchived: false,
        isTabClosed: true,
      });
      expect((await repo.getDocMeta(getSessionRoomId(tree.tabSession.id)))?.meta).toMatchObject({
        isArchived: false,
        isTabClosed: true,
      });
      for (const session of [tree.openedSession, tree.openedFromTabSession]) {
        expect((await repo.getDocMeta(getSessionRoomId(session.id)))?.meta.isArchived).toBe(false);
      }
      await actions.archiveSession(tree.rootSession.id);
      await actions.deleteArchivedSession(tree.rootSession.id);
      for (const session of [tree.rootSession, tree.tabSession]) {
        expect(isLoroRepoDocDeleted(await repo.getDocMeta(getSessionRoomId(session.id)))).toBe(
          true
        );
      }
      for (const session of [tree.openedSession, tree.openedFromTabSession]) {
        const entry = await repo.getDocMeta(getSessionRoomId(session.id));
        expect(isLoroRepoDocDeleted(entry)).toBe(false);
        expect(entry?.meta.isArchived).toBe(false);
      }
      expect(runtime.writer.flockRowPut).not.toHaveBeenCalled();
    } finally {
      await repo.destroy();
    }
  });

  it.each(['archiveSession', 'restoreSession', 'deleteArchivedSession'] as const)(
    '%s rejects failed reads and missing roots without using the UI cache',
    async (action) => {
      const tree = createContainmentSessions('failed-read', true);
      const metaRepo = createSessionMetaRepo(tree.sessions);
      const listDoc = metaRepo.repo.listDoc.bind(metaRepo.repo);
      metaRepo.repo.listDoc = async () => {
        throw new Error('metadata unavailable');
      };
      const actions = await renderActions(createRuntime({ repo: metaRepo.repo }), {
        sessionMetaCache: tree.sessionMetaCache,
      });
      await expect(actions[action](tree.rootSession.id)).rejects.toThrow('metadata unavailable');
      for (const session of tree.sessions) expect(metaRepo.getSession(session.id)).toEqual(session);
      metaRepo.repo.listDoc = listDoc;
      await metaRepo.repo.deleteDoc(getSessionRoomId(tree.rootSession.id));
      await expect(actions[action](tree.rootSession.id)).rejects.toThrow(
        'Session metadata missing'
      );
      expect(metaRepo.getSession(tree.rootSession.id)).toBeUndefined();
      for (const session of tree.sessions.slice(1))
        expect(metaRepo.getSession(session.id)).toEqual(session);
      expect(sendIpcMock).not.toHaveBeenCalled();
    }
  );

  it.each(['archiveSession', 'restoreSession', 'deleteArchivedSession'] as const)(
    '%s refuses a workspace switch while reading targets',
    async (action) => {
      const tree = createContainmentSessions('switch', true);
      const original = createSessionMetaRepo(tree.sessions);
      const replacement = createSessionMetaRepo(tree.sessions);
      const reading = createDeferred();
      const finish = createDeferred();
      const runtime = createRuntime({
        repo: original.repo,
        readSessionOperationTargets: async (id, operation) => {
          const targets = await readSessionOperationTargets(original.repo, id, operation);
          reading.resolve();
          await finish.promise;
          return targets;
        },
      });
      const store = createStore();
      const actions = await renderActions(runtime, { store });
      const result = actions[action](tree.rootSession.id);
      const rejected = expect(result).rejects.toMatchObject({ code: 'session_management_denied' });
      await reading.promise;
      await act(async () => {
        store.set(runtimeAtom, createRuntime({ repo: replacement.repo }));
      });
      finish.resolve();
      await rejected;
      for (const session of tree.sessions) {
        expect(original.getSession(session.id)).toEqual(session);
        expect(replacement.getSession(session.id)).toEqual(session);
      }
      expect(sendIpcMock).not.toHaveBeenCalled();
    }
  );

  it('fences later management writes after a runtime switch without rolling back the first write', async () => {
    const tree = createContainmentSessions('pinned', false);
    const original = createSessionMetaRepo(tree.sessions);
    const replacement = createSessionMetaRepo(tree.sessions);
    const written = createDeferred();
    const finish = createDeferred();
    const write = original.repo.upsertDocMeta.bind(original.repo);
    original.repo.upsertDocMeta = async (id, patch) => {
      await write(id, patch);
      if (id === getSessionRoomId(tree.rootSession.id)) {
        written.resolve();
        await finish.promise;
      }
    };
    const store = createStore();
    const actions = await renderActions(createRuntime({ repo: original.repo }), { store });
    const result = actions.archiveSession(tree.rootSession.id);
    await written.promise;
    const lateChild = { ...tree.tabSession, id: 'late-child' as SessionId };
    original.setMeta(getSessionRoomId(lateChild.id), lateChild);
    await act(async () => {
      store.set(runtimeAtom, createRuntime({ repo: replacement.repo }));
    });
    finish.resolve();
    await expect(result).rejects.toMatchObject({ code: 'session_management_denied' });
    expect(original.getSession(tree.rootSession.id)?.isArchived).toBe(true);
    expect(original.getSession(tree.tabSession.id)?.isArchived).toBe(false);
    for (const session of [tree.openedSession, tree.openedFromTabSession]) {
      expect(original.getSession(session.id)).toEqual(session);
    }
    for (const session of tree.sessions)
      expect(replacement.getSession(session.id)).toEqual(session);
    expect(original.getSession(lateChild.id)).toEqual(lateChild);
  });

  it('surfaces partial archive writes without rollback and repairs them on retry', async () => {
    const tree = createContainmentSessions('partial', false);
    const metaRepo = createSessionMetaRepo(tree.sessions);
    const write = metaRepo.repo.upsertDocMeta.bind(metaRepo.repo);
    metaRepo.repo.upsertDocMeta = async (id, patch) => {
      if (id === getSessionRoomId(tree.tabSession.id)) throw new Error('disk full');
      await write(id, patch);
    };
    const actions = await renderActions(createRuntime({ repo: metaRepo.repo }));
    await expect(actions.archiveSession(tree.rootSession.id)).rejects.toThrow('disk full');
    expect(metaRepo.getSession(tree.rootSession.id)?.isArchived).toBe(true);
    for (const session of tree.sessions.slice(1))
      expect(metaRepo.getSession(session.id)).toEqual(session);
    expect(sendIpcMock.mock.calls).toEqual([
      ['terminal.closeSession', { sessionId: tree.rootSession.id }],
    ]);
    metaRepo.repo.upsertDocMeta = write;
    sendIpcMock.mockImplementationOnce(() => {
      throw new Error('terminal unavailable');
    });
    await actions.archiveSession(tree.rootSession.id);
    for (const session of [tree.rootSession, tree.tabSession])
      expect(metaRepo.getSession(session.id)?.isArchived).toBe(true);
    for (const session of [tree.openedSession, tree.openedFromTabSession])
      expect(metaRepo.getSession(session.id)).toEqual(session);
  });

  const confirmationDialog = () => document.querySelector<HTMLElement>('[role="alertdialog"]');

  const renderConfirmedAction = async (
    action: SubConversationAction,
    runtime: WorkspaceRuntime,
    workingIds: SessionId[],
    options?: {
      docMetaCacheReady?: boolean;
      sessionMetaCache?: Record<string, SessionMeta>;
      store?: ReturnType<typeof createStore>;
      renderToast?: boolean;
    }
  ) => {
    await initI18n('en');
    const jotaiStore = options?.store ?? createStore();
    const ready = options?.docMetaCacheReady ?? true;
    jotaiStore.set(runtimeAtom, runtime);
    jotaiStore.set(docMetaCacheScopeAtom, {
      runtime,
      workspaceId: runtime.workspaceId,
      workspaceSlug: runtime.workspaceSlug,
      ready,
    });
    jotaiStore.set(docMetaCacheReadyAtom, ready);
    jotaiStore.set(sessionMetaCacheAtom, options?.sessionMetaCache ?? {});
    jotaiStore.set(currentWorkspaceIdAtom, 'workspace-1' as WorkspaceId);
    jotaiStore.set(currentWorkspaceSlugAtom, 'workspace-slug');
    const nowMs = 1_000_000;
    jotaiStore.set(lodyPresenceNowMsAtom, nowMs);
    jotaiStore.set(
      lodyPresenceStatesAtom,
      Object.fromEntries(
        workingIds.map((sessionId) => [
          `presence-${sessionId}`,
          {
            kind: 'session',
            sessionId,
            machineId: 'machine' as MachineId,
            instanceId: 'instance',
            status: { type: 'running' },
            updatedAt: nowMs,
          },
        ])
      ) as never
    );
    let confirmed: ConfirmedAction | null = null;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(
          PlatformContext.Provider,
          { value: { ...testPlatform, kind: 'local' } },
          createElement(
            Provider,
            { store: jotaiStore },
            options?.renderToast ? createElement(Toast.Provider, { manager: toastManager }) : null,
            createElement(ConfirmedActionProbe, {
              action,
              onReady: (next) => {
                confirmed = next;
              },
            })
          )
        )
      );
    });
    if (!confirmed) throw new Error('Confirmed action was not initialized');
    return confirmed;
  };

  // Wrapped: returning the pending promise would make the caller await the answer.
  const startConfirmation = async (
    confirmed: ConfirmedAction,
    sessionId: SessionId,
    options?: { confirm?: boolean }
  ) => {
    let result!: Promise<boolean>;
    await act(async () => {
      result = confirmed(sessionId, options);
    });
    await vi.waitFor(() => expect(confirmationDialog()).not.toBeNull());
    return { result };
  };

  const answerConfirmation = async (label: string) => {
    const button = Array.from(confirmationDialog()!.querySelectorAll('button')).find(
      (candidate) => candidate.textContent?.trim() === label
    );
    expect(button).toBeInstanceOf(HTMLButtonElement);
    await act(async () => button!.click());
  };

  const createOpenedSubTree = (prefix: string) => {
    const tree = createContainmentSessions(prefix, false);
    const openedTab = {
      ...tree.tabSession,
      id: `${prefix}-opened-tab` as SessionId,
      parentSessionId: tree.openedSession.id,
      openedBySessionId: tree.openedSession.id,
    };
    const archivedOpened = {
      ...tree.openedSession,
      id: `${prefix}-archived-opened` as SessionId,
      isArchived: true,
    };
    const metaRepo = createSessionMetaRepo([...tree.sessions, openedTab, archivedOpened]);
    return { ...tree, openedTab, archivedOpened, metaRepo };
  };

  const settleSessions = (
    tree: ReturnType<typeof createOpenedSubTree>,
    sessions: readonly SessionMeta[],
    settledAt = Date.now() - 10_000
  ) => {
    for (const session of sessions)
      tree.metaRepo.setMeta(getSessionRoomId(session.id), { ...session, settledAt });
  };

  describe('archive confirmation for opened sub-conversations', () => {
    it('counts active and working sub-conversations, then archives the whole tree', async () => {
      const tree = createOpenedSubTree('confirm-all');
      const runtime = createRuntime({ repo: tree.metaRepo.repo });
      // Work in an opened Session's own Tab makes that sub-conversation working.
      const archive = await renderConfirmedAction('archive', runtime, [tree.openedTab.id]);

      const { result } = await startConfirmation(archive, tree.rootSession.id);
      expect(confirmationDialog()?.textContent).toContain(
        'This conversation opened 2 active sub-conversations.'
      );
      expect(confirmationDialog()?.textContent).toContain(
        '1 is still working; archiving it stops that work.'
      );
      // Nothing is written while the user decides.
      expect(tree.metaRepo.getSession(tree.rootSession.id)?.isArchived).toBe(false);

      await answerConfirmation('Archive all');
      await expect(result).resolves.toBe(true);
      for (const session of [
        tree.rootSession,
        tree.tabSession,
        tree.openedSession,
        tree.openedTab,
        tree.openedFromTabSession,
      ]) {
        expect(tree.metaRepo.getSession(session.id)?.isArchived).toBe(true);
      }
      expect(confirmationDialog()).toBeNull();
    });

    it('archives only the conversation and its Tabs, or nothing on cancel', async () => {
      const tree = createOpenedSubTree('confirm-only');
      const runtime = createRuntime({ repo: tree.metaRepo.repo });
      const archive = await renderConfirmedAction('archive', runtime, []);

      const { result: cancelled } = await startConfirmation(archive, tree.rootSession.id);
      expect(confirmationDialog()?.textContent).toContain('None of them is working right now.');
      await answerConfirmation('Cancel');
      await expect(cancelled).resolves.toBe(false);
      expect(tree.metaRepo.getSession(tree.rootSession.id)?.isArchived).toBe(false);

      const { result: onlyThis } = await startConfirmation(archive, tree.rootSession.id);
      await answerConfirmation('Archive this only');
      await expect(onlyThis).resolves.toBe(true);
      for (const session of [tree.rootSession, tree.tabSession]) {
        expect(tree.metaRepo.getSession(session.id)?.isArchived).toBe(true);
      }
      for (const session of [tree.openedSession, tree.openedTab, tree.openedFromTabSession]) {
        expect(tree.metaRepo.getSession(session.id)?.isArchived).toBe(false);
      }
    });

    it('archives directly when every opened sub-conversation is already archived', async () => {
      const tree = createOpenedSubTree('confirm-none');
      const runtime = createRuntime({ repo: tree.metaRepo.repo });
      const archive = await renderConfirmedAction('archive', runtime, []);

      await act(async () => {
        await expect(archive(tree.archivedOpened.id)).resolves.toBe(true);
      });
      expect(confirmationDialog()).toBeNull();
      expect(tree.metaRepo.getSession(tree.archivedOpened.id)?.isArchived).toBe(true);
    });

    it('asks one question when confirmation is always required', async () => {
      const tree = createOpenedSubTree('confirm-always');
      const runtime = createRuntime({ repo: tree.metaRepo.repo });
      const archive = await renderConfirmedAction('archive', runtime, []);

      // Without sub-conversations, the shared dialog asks the plain question.
      const { result: plain } = await startConfirmation(archive, tree.archivedOpened.id, {
        confirm: true,
      });
      expect(confirmationDialog()?.textContent).toContain('Archive chat?');
      expect(confirmationDialog()?.textContent).not.toContain('sub-conversation');
      await answerConfirmation('Archive');
      await expect(plain).resolves.toBe(true);
      expect(tree.metaRepo.getSession(tree.archivedOpened.id)?.isArchived).toBe(true);

      // With them, the sub-conversation choice is the only dialog.
      const { result: treeArchive } = await startConfirmation(archive, tree.rootSession.id, {
        confirm: true,
      });
      expect(document.querySelectorAll('[role="alertdialog"]')).toHaveLength(1);
      expect(confirmationDialog()?.textContent).toContain('Archive sub-conversations too?');
      await answerConfirmation('Archive all');
      await expect(treeArchive).resolves.toBe(true);
      expect(tree.metaRepo.getSession(tree.openedSession.id)?.isArchived).toBe(true);
    });

    it('reuses confirmed archive targets on the no-dialog path without blocking on flush', async () => {
      const tree = createContainmentSessions('confirmed-fast', false);
      const sessions = tree.sessions.map((session) =>
        session.id === tree.openedSession.id || session.id === tree.openedFromTabSession.id
          ? { ...session, isArchived: true }
          : session
      );
      const sessionMetaCache = Object.fromEntries(
        sessions.map((session) => [getSessionRoomId(session.id), session])
      );
      const metaRepo = createSessionMetaRepo(sessions);
      const neverFlush = createDeferred<void>();
      metaRepo.repo.flush = vi.fn(() => neverFlush.promise);
      const upsertSpy = vi.spyOn(metaRepo.repo, 'upsertDocMeta');
      const readTargetsSpy = vi.fn((sessionId: SessionId, operation: 'archive' | 'archive-tree') =>
        readSessionOperationTargets(metaRepo.repo, sessionId, operation)
      );
      const runtime = createRuntime({
        repo: metaRepo.repo,
        readSessionOperationTargets: readTargetsSpy,
      });
      const archive = await renderConfirmedAction('archive', runtime, [], {
        sessionMetaCache,
      });

      await act(async () => {
        await expect(archive(tree.rootSession.id)).resolves.toBe(true);
      });
      expect(readTargetsSpy).toHaveBeenCalledTimes(1);
      expect(readTargetsSpy).toHaveBeenCalledWith(tree.rootSession.id, 'archive-tree');
      expect(metaRepo.getSession(tree.rootSession.id)?.isArchived).toBe(true);
      expect(metaRepo.getSession(tree.tabSession.id)?.isArchived).toBe(true);
      expect(upsertSpy.mock.calls.map(([id]) => id)).toEqual([
        getSessionRoomId(tree.rootSession.id),
        getSessionRoomId(tree.tabSession.id),
      ]);
      expect(metaRepo.repo.flush).toHaveBeenCalledTimes(1);
    });

    it('shows a retryable toast when background archive flush fails and dismisses it on retry', async () => {
      const tree = createContainmentSessions('flush-retry', false);
      const sessions = tree.sessions.filter((session) => session.id === tree.rootSession.id);
      const metaRepo = createSessionMetaRepo(sessions);
      const firstFlush = createDeferred<void>();
      const secondFlush = createDeferred<void>();
      const flushMock = vi
        .fn<() => Promise<void>>()
        .mockImplementationOnce(() => firstFlush.promise)
        .mockImplementationOnce(() => secondFlush.promise);
      metaRepo.repo.flush = flushMock;
      const runtime = createRuntime({ repo: metaRepo.repo });
      const archive = await renderConfirmedAction('archive', runtime, [], { renderToast: true });

      await act(async () => {
        await expect(archive(tree.rootSession.id)).resolves.toBe(true);
      });
      expect(flushMock).toHaveBeenCalledTimes(1);

      await act(async () => {
        firstFlush.reject();
        await Promise.resolve();
      });
      expect(document.body.textContent).toContain('Could not save archive to disk');
      expect(document.body.textContent).toContain('stream failed');

      const retryButton = [...document.body.querySelectorAll('button')].find(
        (button) => button.textContent?.trim() === 'Retry'
      );
      expect(retryButton).toBeDefined();

      await act(async () => {
        retryButton?.click();
        await Promise.resolve();
      });
      expect(flushMock).toHaveBeenCalledTimes(2);

      await act(async () => {
        secondFlush.resolve(undefined);
        await Promise.resolve();
      });
      expect(document.body.textContent).not.toContain('Could not save archive to disk');
    });

    it('suppresses archive flush failure toast after switching workspace runtime', async () => {
      const tree = createContainmentSessions('flush-stale-runtime', false);
      const sessions = tree.sessions.filter((session) => session.id === tree.rootSession.id);
      const metaRepo = createSessionMetaRepo(sessions);
      const flushDeferred = createDeferred<void>();
      metaRepo.repo.flush = vi.fn(() => flushDeferred.promise);
      const runtime = createRuntime({ repo: metaRepo.repo });
      const otherRuntime = createRuntime({
        workspaceId: 'workspace-2' as WorkspaceId,
        workspaceSlug: 'workspace-2',
      });
      const jotaiStore = createStore();
      const archive = await renderConfirmedAction('archive', runtime, [], {
        store: jotaiStore,
        renderToast: true,
      });

      await act(async () => {
        await expect(archive(tree.rootSession.id)).resolves.toBe(true);
      });

      await act(async () => {
        jotaiStore.set(runtimeAtom, otherRuntime);
        flushDeferred.reject();
        await Promise.resolve();
      });
      expect(document.body.textContent).not.toContain('Could not save archive to disk');
    });
  });

  describe('settle confirmation for opened sub-conversations', () => {
    it('asks, then settles only visible same-tier sub-conversations on "all"', async () => {
      const tree = createOpenedSubTree('settle-all');
      const runtime = createRuntime({ repo: tree.metaRepo.repo });
      // Work in an opened Session's own Tab makes that sub-conversation working.
      const settle = await renderConfirmedAction('settle', runtime, [tree.openedTab.id]);

      const { result } = await startConfirmation(settle, tree.rootSession.id);
      expect(confirmationDialog()?.textContent).toContain(
        'This conversation opened 2 active sub-conversations.'
      );
      expect(confirmationDialog()?.textContent).toContain('1 is still working.');
      // Nothing is written while the user decides.
      expect(tree.metaRepo.getSession(tree.rootSession.id)?.settledAt).toBeUndefined();

      await answerConfirmation('Mark all as completed');
      await expect(result).resolves.toBe(true);
      // Opened Sessions in Focus settle; contained Tabs keep no status fields of their own.
      for (const session of [tree.rootSession, tree.openedSession, tree.openedFromTabSession]) {
        expect(tree.metaRepo.getSession(session.id)?.settledAt).toBeGreaterThan(0);
        expect(tree.metaRepo.getSession(session.id)?.snoozedUntil).toBeUndefined();
      }
      for (const session of [tree.tabSession, tree.openedTab]) {
        expect(tree.metaRepo.getSession(session.id)?.settledAt).toBeUndefined();
      }
      expect(confirmationDialog()).toBeNull();
    });

    it('settles directly when every sub-conversation is settled already', async () => {
      const tree = createOpenedSubTree('settle-same-tier');
      const settledBefore = Date.now() - 10_000;
      settleSessions(tree, [tree.openedSession, tree.openedFromTabSession], settledBefore);
      const runtime = createRuntime({ repo: tree.metaRepo.repo });
      const settle = await renderConfirmedAction('settle', runtime, []);

      await act(async () => {
        await expect(settle(tree.rootSession.id)).resolves.toBe(true);
      });
      expect(confirmationDialog()).toBeNull();
      expect(tree.metaRepo.getSession(tree.rootSession.id)?.settledAt).toBeGreaterThan(0);
      for (const session of [tree.openedSession, tree.openedFromTabSession])
        expect(tree.metaRepo.getSession(session.id)?.settledAt).toBe(settledBefore);
    });

    it('counts and settles a sub-conversation that stored a Later of its own with its parent', async () => {
      const tree = createOpenedSubTree('settle-stored-later');
      tree.metaRepo.setMeta(getSessionRoomId(tree.openedSession.id), {
        ...tree.openedSession,
        snoozedUntil: Date.now() + 60_000,
      });
      const runtime = createRuntime({ repo: tree.metaRepo.repo });
      const settle = await renderConfirmedAction('settle', runtime, []);

      const { result } = await startConfirmation(settle, tree.rootSession.id);
      expect(confirmationDialog()?.textContent).toContain(
        'This conversation opened 2 active sub-conversations.'
      );
      await answerConfirmation('Mark all as completed');
      await expect(result).resolves.toBe(true);
      for (const session of [tree.rootSession, tree.openedSession, tree.openedFromTabSession]) {
        expect(tree.metaRepo.getSession(session.id)?.settledAt).toBeGreaterThan(0);
        expect(tree.metaRepo.getSession(session.id)?.snoozedUntil).toBeUndefined();
      }
    });

    it('snoozes directly without a modal when all sub-conversations are settled or hidden by the active status view scope', async () => {
      const tree = createOpenedSubTree('snooze-visible-scope');
      const runtime = createRuntime({ repo: tree.metaRepo.repo });
      const jotaiStore = createStore();
      // Active status view lists only the root (both children hidden by scope filter).
      const unregister = registerActiveStatusViewStateSource(jotaiStore, {
        workspaceId: runtime.workspaceId,
        getState: () => ({
          sessions: [statusViewSessionFromMeta(tree.rootSession, null)],
          sections: [],
          sectionsLoaded: true,
          canManageSections: true,
          nowMs: Date.now(),
        }),
      });
      try {
        const snooze = await renderConfirmedAction('snooze', runtime, [], { store: jotaiStore });
        await act(async () => {
          await expect(snooze(tree.rootSession.id)).resolves.toBe(true);
        });
        expect(confirmationDialog()).toBeNull();
        expect(tree.metaRepo.getSession(tree.rootSession.id)?.snoozedUntil).toBe(SNOOZE_UNTIL);
        expect(tree.metaRepo.getSession(tree.openedSession.id)?.snoozedUntil).toBeUndefined();
        expect(
          tree.metaRepo.getSession(tree.openedFromTabSession.id)?.snoozedUntil
        ).toBeUndefined();
      } finally {
        unregister();
      }
    });

    it('settles only the conversation, or nothing on cancel', async () => {
      const tree = createOpenedSubTree('settle-only');
      const runtime = createRuntime({ repo: tree.metaRepo.repo });
      const settle = await renderConfirmedAction('settle', runtime, []);

      const { result: cancelled } = await startConfirmation(settle, tree.rootSession.id);
      expect(confirmationDialog()?.textContent).toContain('None of them is working right now.');
      await answerConfirmation('Cancel');
      await expect(cancelled).resolves.toBe(false);
      for (const session of [tree.rootSession, tree.openedSession]) {
        expect(tree.metaRepo.getSession(session.id)?.settledAt).toBeUndefined();
      }

      const { result: onlyThis } = await startConfirmation(settle, tree.rootSession.id);
      await answerConfirmation('Mark this only');
      await expect(onlyThis).resolves.toBe(true);
      expect(tree.metaRepo.getSession(tree.rootSession.id)?.settledAt).toBeGreaterThan(0);
      for (const session of [tree.openedSession, tree.openedFromTabSession]) {
        expect(tree.metaRepo.getSession(session.id)?.settledAt).toBeUndefined();
      }
    });

    it('settles directly when there are no active sub-conversations', async () => {
      const tree = createOpenedSubTree('settle-none');
      const runtime = createRuntime({ repo: tree.metaRepo.repo });
      const settle = await renderConfirmedAction('settle', runtime, []);

      await act(async () => {
        await expect(settle(tree.archivedOpened.id)).resolves.toBe(true);
      });
      expect(confirmationDialog()).toBeNull();
      expect(tree.metaRepo.getSession(tree.archivedOpened.id)?.settledAt).toBeGreaterThan(0);
    });

    it('resolves opened status-view targets from the warm UI cache without scanning Repo', async () => {
      const tree = createContainmentSessions('warm-status', false);
      const leafSession = {
        ...tree.openedFromTabSession,
        id: 'warm-status-leaf' as SessionId,
        openedBySessionId: undefined,
        parentSessionId: undefined,
      };
      const sessions = [...tree.sessions, leafSession];
      const sessionMetaCache = {
        ...tree.sessionMetaCache,
        [getSessionRoomId(leafSession.id)]: leafSession,
      };
      const metaRepo = createSessionMetaRepo(sessions);
      const readTargetsSpy = vi.fn(async () => {
        throw new Error('should not scan Repo when UI cache is warm');
      });
      const runtime = createRuntime({
        repo: metaRepo.repo,
        readSessionOperationTargets: readTargetsSpy,
      });
      const settle = await renderConfirmedAction('settle', runtime, [], {
        docMetaCacheReady: true,
        sessionMetaCache,
      });

      const { result } = await startConfirmation(settle, tree.rootSession.id);
      await answerConfirmation('Mark all as completed');
      await expect(result).resolves.toBe(true);
      expect(readTargetsSpy).not.toHaveBeenCalled();
      for (const session of [tree.rootSession, tree.openedSession, tree.openedFromTabSession]) {
        expect(metaRepo.getSession(session.id)?.settledAt).toBeGreaterThan(0);
      }
      expect(metaRepo.getSession(tree.tabSession.id)?.settledAt).toBeUndefined();

      await act(async () => {
        await expect(settle(leafSession.id)).resolves.toBe(true);
      });
      expect(readTargetsSpy).not.toHaveBeenCalled();
      expect(metaRepo.getSession(leafSession.id)?.settledAt).toBeGreaterThan(0);
    });
  });

  describe.each([
    {
      action: 'snooze' as const,
      labels: {
        title: 'Snooze sub-conversations too?',
        only: 'Snooze this only',
        all: 'Snooze all',
      },
      applied: (meta: SessionMeta | undefined) => meta?.snoozedUntil === SNOOZE_UNTIL,
    },
    {
      action: 'focus' as const,
      labels: {
        title: 'Move sub-conversations to Focus too?',
        only: 'Move this only',
        all: 'Move all to Focus',
      },
      applied: (meta: SessionMeta | undefined) => meta?.focusRestoredAt !== undefined,
    },
  ])('$action confirmation for opened sub-conversations', ({ action, labels, applied }) => {
    it('asks about a settled tree, then applies to every opened sub-conversation on "all"', async () => {
      const tree = createOpenedSubTree(`${action}-all`);
      settleSessions(tree, [tree.rootSession, tree.openedSession, tree.openedFromTabSession]);
      const runtime = createRuntime({ repo: tree.metaRepo.repo });
      const confirmed = await renderConfirmedAction(action, runtime, []);

      const { result } = await startConfirmation(confirmed, tree.rootSession.id);
      expect(confirmationDialog()?.textContent).toContain(labels.title);
      // Nothing is written while the user decides.
      expect(applied(tree.metaRepo.getSession(tree.rootSession.id))).toBe(false);

      await answerConfirmation(labels.all);
      await expect(result).resolves.toBe(true);
      // Opened Sessions follow; contained Tabs keep no status fields of their own.
      for (const session of [tree.rootSession, tree.openedSession, tree.openedFromTabSession]) {
        expect(applied(tree.metaRepo.getSession(session.id))).toBe(true);
      }
      for (const session of [tree.tabSession, tree.openedTab]) {
        expect(applied(tree.metaRepo.getSession(session.id))).toBe(false);
      }
      expect(confirmationDialog()).toBeNull();
    });

    it('applies only to the conversation, or nothing on cancel', async () => {
      const tree = createOpenedSubTree(`${action}-only`);
      settleSessions(tree, [tree.rootSession, tree.openedSession, tree.openedFromTabSession]);
      const runtime = createRuntime({ repo: tree.metaRepo.repo });
      const confirmed = await renderConfirmedAction(action, runtime, []);

      const { result: cancelled } = await startConfirmation(confirmed, tree.rootSession.id);
      await answerConfirmation('Cancel');
      await expect(cancelled).resolves.toBe(false);
      for (const session of [tree.rootSession, tree.openedSession]) {
        expect(applied(tree.metaRepo.getSession(session.id))).toBe(false);
      }

      const { result: onlyThis } = await startConfirmation(confirmed, tree.rootSession.id);
      await answerConfirmation(labels.only);
      await expect(onlyThis).resolves.toBe(true);
      expect(applied(tree.metaRepo.getSession(tree.rootSession.id))).toBe(true);
      for (const session of [tree.openedSession, tree.openedFromTabSession]) {
        expect(applied(tree.metaRepo.getSession(session.id))).toBe(false);
      }
    });

    it('moves the parent alone, without asking, when its sub-conversations follow it', async () => {
      const tree = createOpenedSubTree(`${action}-follow`);
      const runtime = createRuntime({ repo: tree.metaRepo.repo });
      const confirmed = await renderConfirmedAction(action, runtime, []);

      await act(async () => {
        await expect(confirmed(tree.rootSession.id)).resolves.toBe(true);
      });
      expect(confirmationDialog()).toBeNull();
      expect(applied(tree.metaRepo.getSession(tree.rootSession.id))).toBe(true);
      for (const session of [tree.openedSession, tree.openedFromTabSession])
        expect(applied(tree.metaRepo.getSession(session.id))).toBe(false);
    });

    it('refuses a sub-conversation of its own, with no list mounted', async () => {
      const tree = createOpenedSubTree(`${action}-child`);
      const actions = await renderActions(createRuntime({ repo: tree.metaRepo.repo }), {
        docMetaCacheReady: true,
        sessionMetaCache: Object.fromEntries(
          [tree.rootSession, tree.openedSession].map((meta) => [getSessionRoomId(meta.id), meta])
        ),
      });
      const id = tree.openedSession.id;
      const writes = await actions.runStatusViewCommand(
        action === 'snooze'
          ? { type: 'snooze', sessionId: id, until: SNOOZE_UNTIL, includeOpened: false }
          : { type: 'moveToFocus', sessionId: id, includeOpened: false }
      );
      expect(writes).toEqual([]);
    });

    it('applies directly when there are no active sub-conversations', async () => {
      const tree = createOpenedSubTree(`${action}-none`);
      const runtime = createRuntime({ repo: tree.metaRepo.repo });
      const confirmed = await renderConfirmedAction(action, runtime, []);

      await act(async () => {
        await expect(confirmed(tree.archivedOpened.id)).resolves.toBe(true);
      });
      expect(confirmationDialog()).toBeNull();
      expect(applied(tree.metaRepo.getSession(tree.archivedOpened.id))).toBe(true);
    });
  });

  it('a send in a contained Tab brings its snoozed conversation back to Focus', async () => {
    const tree = createOpenedSubTree('send-in-tab');
    tree.metaRepo.setMeta(getSessionRoomId(tree.rootSession.id), {
      ...tree.rootSession,
      snoozedUntil: Date.now() + 60 * 60_000,
    });
    const actions = await renderActions(createRuntime({ repo: tree.metaRepo.repo }));

    await actions.touchSessionActivity(tree.tabSession.id);

    expect(tree.metaRepo.getSession(tree.rootSession.id)?.snoozedUntil).toBeUndefined();
  });

  it("reading a contained Tab clears its conversation's woken unread mark", async () => {
    const tree = createOpenedSubTree('read-in-tab');
    const wokeAt = Date.now() - 60_000;
    const root = {
      ...tree.rootSession,
      lastMessageAt: wokeAt - 10 * 60_000,
      lastReadAt: wokeAt - 10 * 60_000,
      snoozedUntil: wokeAt,
    };
    const tab = { ...tree.tabSession, lastMessageAt: wokeAt - 5 * 60_000 };
    tree.metaRepo.setMeta(getSessionRoomId(root.id), root);
    tree.metaRepo.setMeta(getSessionRoomId(tab.id), tab);
    const actions = await renderActions(createRuntime({ repo: tree.metaRepo.repo }), {
      sessionMetaCache: { [getSessionRoomId(root.id)]: root, [getSessionRoomId(tab.id)]: tab },
    });

    await actions.markSessionRead(tab.id, tab.lastMessageAt);

    expect(tree.metaRepo.getSession(root.id)?.lastReadAt).toBeGreaterThanOrEqual(wokeAt);
  });

  it('reading a Tab that finished after the wake-up clears the woken mark', async () => {
    const tree = createOpenedSubTree('read-tab-after-wake');
    const base = Date.now() - 60 * 60_000;
    const root = {
      ...tree.rootSession,
      lastMessageAt: base + 2_500,
      unreadMessageAt: base + 1_000,
      lastReadAt: base + 1_000,
      snoozedUntil: base + 2_000,
    };
    const tab = { ...tree.tabSession, lastMessageAt: base + 2_500, unreadMessageAt: base + 2_500 };
    tree.metaRepo.setMeta(getSessionRoomId(root.id), root);
    tree.metaRepo.setMeta(getSessionRoomId(tab.id), tab);
    const actions = await renderActions(createRuntime({ repo: tree.metaRepo.repo }), {
      sessionMetaCache: { [getSessionRoomId(root.id)]: root, [getSessionRoomId(tab.id)]: tab },
    });

    await actions.markSessionRead(tab.id, tab.lastMessageAt);

    expect(sessionHasUnreadMessages(tree.metaRepo.getSession(root.id)!)).toBe(false);
  });

  it("reading a contained Tab keeps the main tab's own unread output", async () => {
    const tree = createOpenedSubTree('read-tab-keeps-main');
    const base = Date.now() - 60 * 60_000;
    const root = {
      ...tree.rootSession,
      lastMessageAt: base + 3_000,
      unreadMessageAt: base + 1_500,
      lastReadAt: base + 1_000,
    };
    const tab = { ...tree.tabSession, lastMessageAt: base + 2_000, unreadMessageAt: base + 2_000 };
    tree.metaRepo.setMeta(getSessionRoomId(root.id), root);
    tree.metaRepo.setMeta(getSessionRoomId(tab.id), tab);
    const actions = await renderActions(createRuntime({ repo: tree.metaRepo.repo }), {
      sessionMetaCache: { [getSessionRoomId(root.id)]: root, [getSessionRoomId(tab.id)]: tab },
    });

    await actions.markSessionRead(tab.id, tab.lastMessageAt);

    expect(sessionHasUnreadMessages(tree.metaRepo.getSession(tab.id)!)).toBe(false);
    expect(sessionHasUnreadMessages(tree.metaRepo.getSession(root.id)!)).toBe(true);
  });

  it('a send in a contained Tab does not mark a read main tab unread', async () => {
    const tree = createOpenedSubTree('send-tab-main-read');
    const readAt = Date.now() - 60 * 60_000;
    const root = { ...tree.rootSession, lastMessageAt: readAt, lastReadAt: readAt };
    tree.metaRepo.setMeta(getSessionRoomId(root.id), root);
    const actions = await renderActions(createRuntime({ repo: tree.metaRepo.repo }));

    await actions.touchSessionActivity(tree.tabSession.id);

    const after = tree.metaRepo.getSession(root.id)!;
    expect(after.lastMessageAt).toBeGreaterThan(readAt);
    expect(sessionHasUnreadMessages(after)).toBe(false);
  });

  it('plugin create signs and activates exactly the reserved initial turn and fails closed without its device signer', async () => {
    const { bindClientSessionCreate } = await import('../src/plugins/client-session-create');
    const { encryptedDispatchSigner } = await import('./helpers/encrypted-dispatch-signer');
    const id = crypto.randomUUID() as SessionId;
    const meta = existingSession(id);
    const metadata = createSessionMetaRepo([meta]);
    const runtime = createRuntime({ repo: metadata.repo });
    const signer = encryptedDispatchSigner();
    Object.assign(runtime, { contentMode: 'e2ee' });
    const create = bindClientSessionCreate(
      runtime,
      meta.userId,
      runtime.workspaceId,
      meta.machineId,
      new AbortController().signal,
      async () => ({
        type: 'plugin/session-create',
        sessionId: id,
        userId: meta.userId,
        cliType: 'builtin',
        agentType: 'codex',
        createdAt: meta.createdAt,
        archived: false,
        role: {
          snapshot: { id: 'reviewer', revision: 2, name: 'Reviewer', emoji: 'R' },
          prefix: 'Review carefully',
          modeId: 'plan',
        },
      })
    );
    const target = {
      workspaceId: runtime.workspaceId,
      machineId: meta.machineId,
    } as import('@lody/plugin-sdk').MachineRef;
    const request = { requestId: 'request', prompt: 'hello', skillIds: ['review'] };
    await expect(create(target, request)).rejects.toThrow();
    expect(await readHistory(runtime, id)).toEqual([]);
    Object.assign(runtime, { prepareEncryptedDispatch: signer.prepareEncryptedDispatch });
    expect(await Promise.all([create(target, request), create(target, request)])).toEqual([
      expect.objectContaining({ sessionId: id }),
      expect.objectContaining({ sessionId: id }),
    ]);
    await create(target, request);
    expect(await readHistory(runtime, id)).toEqual([
      expect.objectContaining({
        id: signer.signed[0]?.userTurnId,
        e2eeIntent: expect.any(String),
        items: [{ type: 'text', text: 'hello $review' }],
      }),
    ]);
    expect(signer.signed[0]?.inputConfig).toMatchObject({
      prompt: 'Review carefully\n\nhello $review',
      inputBlocks: [{ type: 'text', text: 'hello $review' }],
      agentRoleId: 'reviewer',
      modeId: 'plan',
    });
    expect(metadata.getSession(id)?.latestUserMsgId).toBe(signer.signed[0]?.userTurnId);
  });

  it('plugin queued input stores the signed member input, and refuses an unsigned retry', async () => {
    const tree = createOpenedSubTree('plugin-send');
    const meta = { ...tree.rootSession, cliType: 'builtin', agentType: 'codex' } as SessionMeta;
    tree.metaRepo.setMeta(getSessionRoomId(meta.id), meta);
    const runtime = createRuntime({ repo: tree.metaRepo.repo });
    const { encryptedDispatchSigner } = await import('./helpers/encrypted-dispatch-signer');
    const signer = encryptedDispatchSigner();
    Object.assign(runtime, {
      contentMode: 'e2ee',
      prepareEncryptedDispatch: signer.prepareEncryptedDispatch,
    });
    const { executeSessionLifecycle } = await import('../src/commands/session-lifecycle');
    const actions = await renderActions(runtime);
    const rows: Record<string, unknown>[] = [];
    runtime.writer.enqueueSessionMessage = async (_id, row) => {
      rows.push(row);
    };
    const send = () =>
      executeSessionLifecycle(
        'sessionSend',
        { prompt: 'hello' },
        meta,
        runtime,
        'synthetic-member',
        actions,
        new AbortController().signal
      );
    const { registerComposerTransform } = await import('../src/plugins/composer-before-send');
    const owner = new AbortController();
    registerComposerTransform(runtime.workspaceId, owner.signal, ({ text }) => `${text}: signed`);
    const approval = vi.spyOn(window, 'confirm').mockReturnValue(false);
    try {
      await expect(send()).rejects.toThrow('cancelled');
      expect(rows).toEqual([]);
      expect(signer.signed).toEqual([]);
      approval.mockReturnValue(true);
      const receipt = await send();
      expect(approval).toHaveBeenLastCalledWith(
        'Send this plugin-modified message?\n\nhello: signed'
      );
      expect(signer.signed[0]?.inputConfig).toMatchObject({ prompt: 'hello: signed' });
      expect(rows[0]?.acpSessionConfig).toMatchObject({ prompt: 'hello: signed' });
      expect(receipt).toMatchObject({ disposition: 'queued' });
      expect(rows).toEqual([
        expect.objectContaining({
          userId: 'synthetic-member',
          userTurnId: signer.signed[0]?.userTurnId,
          e2eeIntent: expect.any(String),
        }),
      ]);
      Object.assign(runtime, { prepareEncryptedDispatch: undefined });
      await expect(send()).rejects.toThrow();
      expect(rows).toHaveLength(1);
    } finally {
      approval.mockRestore();
      owner.abort();
    }
  });

  it('protected plugin interaction refuses the unsigned permission writer', async () => {
    const tree = createOpenedSubTree('plugin-approval');
    const runtime = createRuntime({ repo: tree.metaRepo.repo });
    Object.assign(runtime, { contentMode: 'e2ee' });
    const actions = await renderActions(runtime);
    const { executeSessionLifecycle } = await import('../src/commands/session-lifecycle');
    await expect(
      executeSessionLifecycle(
        'sessionRespondInteraction',
        {
          requestId: 'test-request',
          outcome: { outcome: 'cancelled' },
        },
        tree.rootSession,
        runtime,
        'synthetic-member',
        actions,
        new AbortController().signal
      )
    ).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('persists a 4 KiB annotation under the invoking plugin id for offline readers', async () => {
    const tree = createOpenedSubTree('plugin-annotation');
    const meta = {
      ...tree.rootSession,
      userId: 'user-1',
      annotations: { other: { untouched: true } },
    };
    tree.metaRepo.setMeta(getSessionRoomId(meta.id), meta);
    const runtime = createRuntime({ repo: tree.metaRepo.repo });
    const actions = await renderActions(runtime);
    const set = (value: string) =>
      actions.executePluginSessionCommand(
        runtime.workspaceId,
        meta.machineId,
        meta.id,
        'sessionSetAnnotation',
        { value },
        new AbortController().signal,
        'reviewer'
      );
    const exact = 'é'.repeat(2047);
    await set(exact);
    await expect(set(exact + 'x')).rejects.toThrow('4 KiB');
    const { sessionSummaryFacts } = await import('@lody/shared/plugins/history');
    const persisted = tree.metaRepo.getSession(meta.id)!;
    expect(sessionSummaryFacts(persisted, 'user-1', false, undefined).annotations).toEqual({
      other: { untouched: true },
      reviewer: exact,
    });
  });

  it('plugin pinning uses the session writer only for the installed machine', async () => {
    const tree = createOpenedSubTree('plugin-pin');
    const runtime = createRuntime({ repo: tree.metaRepo.repo });
    const actions = await renderActions(runtime);
    const pin = (machine: string) =>
      actions.executePluginSessionCommand(
        runtime.workspaceId,
        machine,
        tree.rootSession.id,
        'sessionSetPinned',
        { pinned: true },
        new AbortController().signal
      );
    await expect(pin('wrong-machine')).rejects.toMatchObject({ code: 'forbidden' });
    expect(tree.metaRepo.getSession(tree.rootSession.id)?.isPinned).not.toBe(true);
    await pin(tree.rootSession.machineId!);
    expect(tree.metaRepo.getSession(tree.rootSession.id)?.isPinned).toBe(true);
  });

  it('status actions on an opened tree leave archived sub-conversations alone', async () => {
    const tree = createOpenedSubTree('tree-archived');
    // Settled rows are the ones an opened tree still writes one by one.
    settleSessions(tree, [tree.rootSession, tree.openedSession, tree.openedFromTabSession]);
    const until = Date.now() + 60 * 60_000;
    const actions = await renderActions(createRuntime({ repo: tree.metaRepo.repo }));

    await actions.snoozeSession(tree.rootSession.id, until, { includeOpenedSessions: true });

    expect(tree.metaRepo.getSession(tree.openedSession.id)?.snoozedUntil).toBe(until);
    expect(tree.metaRepo.getSession(tree.openedFromTabSession.id)?.snoozedUntil).toBe(until);
    expect(tree.metaRepo.getSession(tree.archivedOpened.id)?.snoozedUntil).toBeUndefined();
  });

  it('preserves child state when only the parent is dragged into Focus', async () => {
    const tree = createOpenedSubTree('drag-focus');
    tree.metaRepo.setMeta(getSessionRoomId(tree.openedSession.id), {
      ...tree.openedSession,
      snoozedUntil: Date.now() + 60_000,
    });
    const actions = await renderActions(createRuntime({ repo: tree.metaRepo.repo }));

    // The list shows the root settled; its opened sub-conversations are not listed.
    await actions.runStatusViewCommand(
      { type: 'move', sessionId: tree.rootSession.id, to: { area: 'focus' }, beforeId: null },
      {
        sessions: [
          {
            ...statusViewSessionFromMeta(tree.rootSession, null),
            settledAt: Date.now(),
          },
        ],
        sections: [],
        sectionsLoaded: true,
        canManageSections: true,
        nowMs: Date.now(),
      }
    );

    const root = tree.metaRepo.getSession(tree.rootSession.id);
    expect(isPinOrderKey(root?.orderKey)).toBe(true);
    expect(root?.settledAt).toBeUndefined();
    expect(root?.focusRestoredAt).toBeGreaterThan(0);
    expect(tree.metaRepo.getSession(tree.openedSession.id)?.snoozedUntil).toBeGreaterThan(0);
    for (const session of [tree.openedSession, tree.openedFromTabSession]) {
      const meta = tree.metaRepo.getSession(session.id);
      expect(meta?.focusRestoredAt).toBeUndefined();
      expect(meta?.orderKey).toBeUndefined();
    }
    // Contained Tabs are never status targets.
    expect(tree.metaRepo.getSession(tree.tabSession.id)?.focusRestoredAt).toBeUndefined();
  });

  it.each([
    ['archiveSession', 'finish'],
    ['archiveSession', 'fail'],
    ['deleteArchivedSession', 'finish'],
    ['deleteArchivedSession', 'fail'],
  ] as const)(
    '%s drops held sends of its targets; a preparation that settles late (%s) never writes',
    async (action, settle) => {
      const tree = createContainmentSessions(
        `held-${action}-${settle}`,
        action !== 'archiveSession'
      );
      tree.openedSession.isArchived = false;
      const metaRepo = createSessionMetaRepo(tree.sessions);
      const runtime = createRuntime({ repo: metaRepo.repo });
      const actions = await renderActions(runtime);
      // The root's upload ignores cancellation, so the action must join it.
      preparationsIgnoringAbort.add(tree.rootSession.id);
      const rootSend = await actions.addSessionHistory(tree.rootSession.id, userInput('root'), {
        dispatch: true,
        attachments: [imageDraft('att-root')],
      });
      const tabSend = await actions.addSessionHistory(tree.tabSession.id, userInput('tab'), {
        dispatch: true,
        attachments: [imageDraft('att-tab')],
      });
      const openedSend = await actions.addSessionHistory(
        tree.openedSession.id,
        userInput('opened'),
        {
          dispatch: true,
          attachments: [imageDraft('att-opened')],
        }
      );
      const [rootPreparation, , openedPreparation] = heldPreparations;

      const running = actions[action](tree.rootSession.id);
      await whenAborted(rootPreparation.signal);
      if (action === 'archiveSession') {
        // The archive is the local commit; joining the stalled upload is its tail.
        await expect(running).resolves.toBeUndefined();
        expect(metaRepo.getSession(tree.rootSession.id)).toMatchObject({ isArchived: true });
      }
      rootPreparation[settle]();
      await expect(running).resolves.toBeUndefined();

      expect(runtime.pendingSends?.getSnapshot().map((send) => send.id)).toEqual([openedSend.id]);
      expect(openedPreparation.signal.aborted).toBe(false);
      expect(metaRepo.getSession(tree.openedSession.id)).toEqual(tree.openedSession);
      const written = await readHistory(runtime, tree.rootSession.id);
      expect(written.map((turn) => turn.id)).not.toContain(rootSend.id);
      expect(written.map((turn) => turn.id)).not.toContain(tabSend.id);
      for (const session of [tree.rootSession, tree.tabSession]) {
        if (action === 'archiveSession') {
          expect(metaRepo.getSession(session.id)).toMatchObject({ isArchived: true });
          expect(metaRepo.getSession(session.id)?.latestUserMsgId).toBeUndefined();
        } else expect(metaRepo.getSession(session.id)).toBeUndefined();
      }
      openedPreparation.finish();
      await whenSessionDrained(runtime.pendingSends!, tree.openedSession.id);
      expect((await readHistory(runtime, tree.openedSession.id)).map((turn) => turn.id)).toContain(
        openedSend.id
      );
    }
  );

  it('archives a conversation that exists only as a held creation, and drops held child creations', async () => {
    const tree = createContainmentSessions('held-creation-archive', false);
    const metaRepo = createSessionMetaRepo(tree.sessions);
    const runtime = createRuntime({ repo: metaRepo.repo });
    const actions = await renderActions(runtime);
    const unwrittenId = 'held-creation-only' as SessionId;
    const childId = 'held-creation-child' as SessionId;

    await actions.startSession(createSessionPayload(unwrittenId), userInput('new'), [
      imageDraft('att-new'),
    ]);
    await actions.startSession(
      { ...createSessionPayload(childId), parentSessionId: tree.rootSession.id },
      userInput('child'),
      [imageDraft('att-child')]
    );
    expect(runtime.pendingSends?.getSnapshot().map((send) => send.sessionId)).toEqual([
      unwrittenId,
      childId,
    ]);

    await expect(actions.archiveSession(unwrittenId)).resolves.toBeUndefined();
    expect(runtime.pendingSends?.hasSession(unwrittenId)).toBe(false);
    expect(metaRepo.getSession(unwrittenId)).toBeUndefined();

    await actions.archiveSession(tree.rootSession.id);
    expect(runtime.pendingSends?.getSnapshot()).toEqual([]);
    expect(metaRepo.getSession(childId)).toBeUndefined();
    expect(metaRepo.getSession(tree.rootSession.id)).toMatchObject({ isArchived: true });
    for (const preparation of heldPreparations) preparation.finish();
    expect(await readHistory(runtime, childId)).toEqual([]);
  });

  it('archives a Tab whose in-flight creation commits after the archive scanned', async () => {
    const tree = createContainmentSessions('late-tab', false);
    const metaRepo = createSessionMetaRepo(tree.sessions);
    const runtime = createRuntime({ repo: metaRepo.repo });
    const actions = await renderActions(runtime);
    const lateTabId = 'late-tab-created' as SessionId;
    const creationStarted = createDeferred();
    const releaseCreation = createDeferred();
    const lateTabArchived = createDeferred();
    let creationHeld = false;
    const writer = runtime.writer as { upsertDocMeta: WorkspaceRuntime['writer']['upsertDocMeta'] };
    const upsert = writer.upsertDocMeta.bind(writer);
    writer.upsertDocMeta = async (roomId, patch) => {
      if (roomId === getSessionRoomId(lateTabId) && !creationHeld) {
        creationHeld = true;
        creationStarted.resolve();
        await releaseCreation.promise;
      }
      await upsert(roomId, patch);
      if (roomId === getSessionRoomId(lateTabId) && patch.isArchived === true)
        lateTabArchived.resolve();
    };

    await actions.startSession(
      { ...createSessionPayload(lateTabId), parentSessionId: tree.rootSession.id },
      userInput('late'),
      [imageDraft('att-late')]
    );
    heldPreparations.at(-1)!.finish();
    await creationStarted.promise;

    await actions.archiveSession(tree.rootSession.id);
    expect(metaRepo.getSession(tree.rootSession.id)).toMatchObject({ isArchived: true });
    expect(metaRepo.getSession(lateTabId)).toBeUndefined();

    releaseCreation.resolve();
    await lateTabArchived.promise;
    expect(metaRepo.getSession(lateTabId)).toMatchObject({
      parentSessionId: tree.rootSession.id,
      isArchived: true,
    });
    expect(await readHistory(runtime, lateTabId)).toEqual([]);
  });

  it('does not archive a late Tab under a root restored before the creation commits', async () => {
    const tree = createContainmentSessions('late-tab-restore', false);
    const metaRepo = createSessionMetaRepo(tree.sessions);
    const runtime = createRuntime({ repo: metaRepo.repo });
    const actions = await renderActions(runtime);
    const lateTabId = 'late-tab-restore-created' as SessionId;
    const creationStarted = createDeferred();
    const releaseCreation = createDeferred();
    let creationHeld = false;
    const writer = runtime.writer as { upsertDocMeta: WorkspaceRuntime['writer']['upsertDocMeta'] };
    const upsert = writer.upsertDocMeta.bind(writer);
    writer.upsertDocMeta = async (roomId, patch) => {
      if (roomId === getSessionRoomId(lateTabId) && !creationHeld) {
        creationHeld = true;
        creationStarted.resolve();
        await releaseCreation.promise;
      }
      await upsert(roomId, patch);
    };
    await actions.startSession(
      { ...createSessionPayload(lateTabId), parentSessionId: tree.rootSession.id },
      userInput('late'),
      [imageDraft('att-late')]
    );
    heldPreparations.at(-1)!.finish();
    await creationStarted.promise;

    await actions.archiveSession(tree.rootSession.id);
    // Restore reads its targets before the late Tab exists, then waits for the
    // archive's still-running cleanup, which joins the creation.
    const restoring = actions.restoreSession(tree.rootSession.id);
    releaseCreation.resolve();
    await restoring;

    expect(metaRepo.getSession(tree.rootSession.id)).toMatchObject({ isArchived: false });
    expect(metaRepo.getSession(lateTabId)).toMatchObject({ parentSessionId: tree.rootSession.id });
    expect(metaRepo.getSession(lateTabId)?.isArchived).not.toBe(true);
  });

  it('archives a new conversation whose metadata exists without joining its in-flight write', async () => {
    const tree = createContainmentSessions('creation-in-flight', false);
    const metaRepo = createSessionMetaRepo(tree.sessions);
    const runtime = createRuntime({ repo: metaRepo.repo });
    // The archive's cancellation joins the in-flight write; keep its promise.
    const pendingSends = runtime.pendingSends!;
    const cancelSessions = pendingSends.cancelSessions;
    const cancellations: Promise<void>[] = [];
    pendingSends.cancelSessions = (ids) => {
      const cancellation = cancelSessions(ids);
      cancellations.push(cancellation);
      return cancellation;
    };
    const actions = await renderActions(runtime);
    const sessionId = 'creation-in-flight-new' as SessionId;
    const writing = createDeferred();
    const releaseWrite = createDeferred();
    const writer = runtime.writer as {
      appendSessionTurn: WorkspaceRuntime['writer']['appendSessionTurn'];
    };
    const append = writer.appendSessionTurn.bind(writer);
    writer.appendSessionTurn = async (id, entry) => {
      if (id === sessionId) {
        writing.resolve();
        await releaseWrite.promise;
      }
      return append(id, entry);
    };

    await actions.startSession(createSessionPayload(sessionId), userInput('new'), [
      imageDraft('att-new'),
    ]);
    heldPreparations.at(-1)!.finish();
    await writing.promise;
    expect(runtime.pendingSends?.hasPendingCreation(sessionId)).toBe(true);

    await actions.archiveSession(sessionId);
    expect(metaRepo.getSession(sessionId)).toMatchObject({ isArchived: true });

    releaseWrite.resolve();
    await Promise.all(cancellations);
    // The turn already past its abort check lands, but an archived session never starts.
    expect(metaRepo.getSession(sessionId)?.latestUserMsgId).toBeUndefined();
  });

  it('keeps the archive when cleanup fails, and restore finishes the cancellation first', async () => {
    const tree = createContainmentSessions('cleanup-failure', false);
    const metaRepo = createSessionMetaRepo(tree.sessions);
    metaRepo.repo.flush = () => new Promise<void>(() => {});
    const runtime = createRuntime({ repo: metaRepo.repo });
    const pendingSends = runtime.pendingSends!;
    const cancelSessions = pendingSends.cancelSessions;
    const actions = await renderActions(runtime);
    const leftover = await actions.addSessionHistory(tree.rootSession.id, userInput('left'), {
      dispatch: true,
      attachments: [imageDraft('att-left')],
    });
    const preparation = heldPreparations.at(-1)!;
    pendingSends.cancelSessions = () => Promise.reject(new Error('Input storage is closed'));

    await actions.archiveSession(tree.rootSession.id);
    for (const session of [tree.rootSession, tree.tabSession])
      expect(metaRepo.getSession(session.id)).toMatchObject({ isArchived: true });

    // Un-archiving would make the surviving input deliverable again.
    const refused = await actions.restoreSession(tree.rootSession.id).then(
      () => undefined,
      (error: unknown) => error
    );
    expect(refused).toBeInstanceOf(ArchivedInputCleanupPendingError);
    expect((refused as Error).cause).toEqual(new Error('Input storage is closed'));
    expect(metaRepo.getSession(tree.rootSession.id)).toMatchObject({ isArchived: true });
    expect(pendingSends.has(leftover.id)).toBe(true);

    // The next restore after the fault clears cancels it, then restores.
    pendingSends.cancelSessions = cancelSessions;
    await actions.restoreSession(tree.rootSession.id);
    expect(metaRepo.getSession(tree.rootSession.id)).toMatchObject({ isArchived: false });
    expect(preparation.signal.aborted).toBe(true);
    expect(pendingSends.has(leftover.id)).toBe(false);
    expect((await readHistory(runtime, tree.rootSession.id)).map((turn) => turn.id)).not.toContain(
      leftover.id
    );
    await actions.archiveSession(tree.rootSession.id);
    for (const session of [tree.rootSession, tree.tabSession])
      expect(metaRepo.getSession(session.id)).toMatchObject({ isArchived: true });

    // That cleanup succeeded, so a later storage fault does not block restore.
    pendingSends.cancelSessions = () => Promise.reject(new Error('Input storage is closed'));
    await actions.restoreSession(tree.rootSession.id);
    expect(metaRepo.getSession(tree.rootSession.id)).toMatchObject({ isArchived: false });
  });

  it('deletes a conversation together with its held send', async () => {
    const tree = createContainmentSessions('delete-held', false);
    const repo = await LoroRepo.create({});
    try {
      await repo.upsertDocMeta(getSessionRoomId(tree.rootSession.id), tree.rootSession);
      const runtime = createRuntime({ repo });
      const actions = await renderActions(runtime);
      preparationsIgnoringAbort.add(tree.rootSession.id);
      const held = await actions.addSessionHistory(tree.rootSession.id, userInput('delete me'), {
        dispatch: true,
        attachments: [imageDraft('att-delete')],
      });
      const [preparation] = heldPreparations;

      const deleting = actions.deleteSessions([tree.rootSession.id]);
      await whenAborted(preparation.signal);
      preparation.finish();
      await deleting;

      expect(
        isLoroRepoDocDeleted(await repo.getDocMeta(getSessionRoomId(tree.rootSession.id)))
      ).toBe(true);
      expect(runtime.pendingSends?.has(held.id)).toBe(false);
      expect(await readHistory(runtime, tree.rootSession.id)).toEqual([]);
    } finally {
      await repo.destroy();
    }
  });

  it('archives an already archived root again to repair tabs without following opener cycles', async () => {
    const {
      rootSession,
      tabSession,
      openedSession,
      openedFromTabSession,
      sessions,
      sessionMetaCache,
    } = createContainmentSessions('retry', false);
    rootSession.isArchived = true;
    rootSession.openedBySessionId = openedSession.id;
    const metaRepo = createSessionMetaRepo(sessions);
    const actions = await renderActions(createRuntime({ repo: metaRepo.repo }), {
      sessionMetaCache,
    });

    await actions.archiveSession(rootSession.id);
    await actions.archiveSession(rootSession.id);

    for (const session of [rootSession, tabSession]) {
      expect(metaRepo.getSession(session.id)).toMatchObject({ isArchived: true });
    }
    for (const session of [openedSession, openedFromTabSession]) {
      expect(metaRepo.getSession(session.id)).toEqual(session);
    }
  });

  it('restores child tabs without restoring independently opened session workspaces', async () => {
    const { rootSession, tabSession, openedSession, openedFromTabSession, sessionMetaCache } =
      createContainmentSessions('restore', true);
    openedSession.machineId = rootSession.machineId;
    const metaRepo = createSessionMetaRepo(Object.values(sessionMetaCache));
    metaRepo.setMeta(getMachineRoomId(rootSession.machineId), {
      needToArchiveSessions: {
        [rootSession.id]: true,
        [openedSession.id]: true,
      },
      needToDeleteSessions: {
        [rootSession.id]: true,
        [openedSession.id]: true,
      },
    });
    metaRepo.setMeta(getMachineRoomId(openedFromTabSession.machineId), {
      needToArchiveSessions: { [openedFromTabSession.id]: true },
      needToDeleteSessions: { [openedFromTabSession.id]: true },
    });
    const runtime = createRuntime({ repo: metaRepo.repo });
    const actions = await renderActions(runtime, { sessionMetaCache });

    await actions.restoreSession(rootSession.id);

    for (const session of [rootSession, tabSession]) {
      expect(metaRepo.getSession(session.id)).toMatchObject({ isArchived: false });
    }
    for (const session of [openedSession, openedFromTabSession]) {
      expect(metaRepo.getSession(session.id)).toMatchObject({ isArchived: true });
    }
    // Restore is a state change only; legacy queue entries written by older
    // clients are left for the daemon to discard.
    expect(metaRepo.getMeta(getMachineRoomId(rootSession.machineId))).toMatchObject({
      needToArchiveSessions: { [rootSession.id]: true, [openedSession.id]: true },
      needToDeleteSessions: { [rootSession.id]: true, [openedSession.id]: true },
    });
    expect(runtime.writer.flockRowDelete).not.toHaveBeenCalled();
  });

  it('deletes exactly the requested Session before metadata hydration completes', async () => {
    const { rootSession, tabSession, openedSession, openedFromTabSession, sessionMetaCache } =
      createContainmentSessions('exact-delete', false);
    const metaRepo = createSessionMetaRepo(Object.values(sessionMetaCache));
    const runtime = createRuntime({
      repo: metaRepo.repo,
      readSessionOperationTargets: async () => {
        throw new Error('Session metadata is still loading');
      },
    });
    const store = createStore();
    const targetLease = editRunConfigDraft(store, tabSession.id);
    editRunConfigDraft(store, rootSession.id);
    editRunConfigDraft(store, tabSession.id, 'other-workspace');
    const actions = await renderActions(runtime, {
      store,
      sessionMetaCache,
      docMetaCacheReady: false,
    });

    await actions.deleteSessions([tabSession.id]);

    expect(metaRepo.getSession(rootSession.id)).toMatchObject({ isArchived: false });
    expect(metaRepo.getSession(tabSession.id)).toBeUndefined();
    expect(
      [...store.get(sessionRunConfigDraftsAtom).values()].map(({ scope }) => [
        scope.workspaceId,
        scope.sessionId,
      ])
    ).toEqual([
      ['workspace-1', rootSession.id],
      ['other-workspace', tabSession.id],
    ]);
    expect(targetLease.active).toBe(false);
    store.set(editSessionRunConfigDraftAtom, {
      lease: targetLease,
      edit: { type: 'config', configId: 'fast', value: true },
    });
    expect(store.get(sessionRunConfigDraftsAtom).size).toBe(2);
    expect(metaRepo.getSession(openedSession.id)).toMatchObject({
      isArchived: false,
      openedBySessionId: rootSession.id,
    });
    expect(metaRepo.getSession(openedFromTabSession.id)).toMatchObject({
      isArchived: false,
      openedBySessionId: tabSession.id,
      openedByRootSessionId: rootSession.id,
    });
    for (const session of [openedSession, openedFromTabSession]) {
      expect(runtime.writer.deleteDoc).not.toHaveBeenCalledWith(getSessionRoomId(session.id));
      expect(runtime.writer.flockRowDelete).not.toHaveBeenCalledWith(
        expect.any(String),
        machineFlockKeys.sessionLaunchConfig(session.id)
      );
    }
  });

  it('keeps active opened Sessions and their machine queues after archive then delete', async () => {
    const { rootSession, tabSession, openedSession, openedFromTabSession, sessionMetaCache } =
      createContainmentSessions('archive-delete', false);
    for (const session of [openedSession, openedFromTabSession]) {
      session.machineId = rootSession.machineId;
      session.repoFullName = 'loro-dev/lody';
      session.branchName = `lody/${session.id}`;
      session.baseBranch = 'main';
      session.isWorktree = true;
    }
    const metaRepo = createSessionMetaRepo(Object.values(sessionMetaCache));
    metaRepo.setMeta(getMachineRoomId(rootSession.machineId), {
      needToArchiveSessions: {
        [openedSession.id]: true,
        [openedFromTabSession.id]: true,
      },
      needToDeleteSessions: {
        [openedSession.id]: true,
        [openedFromTabSession.id]: true,
      },
    });
    const runtime = createRuntime({ repo: metaRepo.repo });
    const store = createStore();
    editRunConfigDraft(store, rootSession.id);
    editRunConfigDraft(store, tabSession.id);
    editRunConfigDraft(store, openedSession.id);
    const drafts = store.get(sessionRunConfigDraftsAtom);
    const actions = await renderActions(runtime, {
      store,
      docMetaCacheReady: true,
      sessionMetaCache,
    });

    await actions.archiveSession(rootSession.id);
    expect(store.get(sessionRunConfigDraftsAtom)).toBe(drafts);
    for (const session of [openedSession, openedFromTabSession]) {
      expect(metaRepo.getSession(session.id)).toMatchObject({ isArchived: false });
    }
    vi.mocked(runtime.writer.flockRowPut).mockClear();
    vi.mocked(runtime.writer.flockRowDelete).mockClear();
    vi.mocked(runtime.writer.deleteDoc).mockClear();

    await actions.deleteArchivedSession(rootSession.id);
    expect(
      [...store.get(sessionRunConfigDraftsAtom).values()].map(({ scope }) => scope.sessionId)
    ).toEqual([openedSession.id]);

    expect(metaRepo.getSession(rootSession.id)).toBeUndefined();
    expect(metaRepo.getSession(tabSession.id)).toBeUndefined();
    expect(metaRepo.getSession(openedSession.id)).toMatchObject({
      isArchived: false,
      openedBySessionId: rootSession.id,
    });
    expect(metaRepo.getSession(openedFromTabSession.id)).toMatchObject({
      isArchived: false,
      openedBySessionId: tabSession.id,
      openedByRootSessionId: rootSession.id,
    });
    for (const session of [openedSession, openedFromTabSession]) {
      expect(runtime.writer.deleteDoc).not.toHaveBeenCalledWith(getSessionRoomId(session.id));
      expect(runtime.writer.flockRowPut).not.toHaveBeenCalledWith(
        expect.any(String),
        machineFlockKeys.deleteSessionCommand(session.id),
        expect.any(Object)
      );
      expect(runtime.writer.flockRowDelete).not.toHaveBeenCalledWith(
        expect.any(String),
        machineFlockKeys.sessionLaunchConfig(session.id)
      );
    }
    expect(metaRepo.getMeta(getMachineRoomId(rootSession.machineId))).toMatchObject({
      needToArchiveSessions: {
        [openedSession.id]: true,
        [openedFromTabSession.id]: true,
      },
      needToDeleteSessions: {
        [openedSession.id]: true,
        [openedFromTabSession.id]: true,
      },
    });
  });

  it('setSessionParentConversation enforces management guard, catches stale-cache cycles from fresh Repo reads, and persists attach/reparent/detach', async () => {
    const parentA = existingSession('parent-a' as SessionId);
    const parentB = existingSession('parent-b' as SessionId);
    const standalone = existingSession('standalone-1' as SessionId);
    const unauthorizedSession: SessionMeta = {
      ...existingSession('foreign-session' as SessionId),
      machineId: 'machine-foreign' as MachineId,
      userId: 'other-user',
    };
    const all = [parentA, parentB, standalone, unauthorizedSession];
    const metaRepo = createSessionMetaRepo(all);
    const runtime = createRuntime({ repo: metaRepo.repo });
    visibilityIndexOverride.current = {
      machines: new Map(),
      accessByMachineId: new Map([
        [
          'machine-1' as MachineId,
          {
            machineId: 'machine-1' as MachineId,
            ownerUserId: 'synthetic-session-account',
            sharedWithTeam: false,
            updatedAt: 1,
          },
        ],
      ]),
      isLoading: false,
    };
    const actions = await renderActions(runtime, {
      docMetaCacheReady: true,
      sessionMetaCache: Object.fromEntries(
        [parentA, parentB, standalone].map((s) => [getSessionRoomId(s.id), s])
      ),
    });

    // Unauthorized machine/session is rejected before any Repo write (both as target and as parent).
    await expect(
      actions.setSessionParentConversation(unauthorizedSession.id, parentA.id)
    ).rejects.toThrow();
    expect(metaRepo.getSession(unauthorizedSession.id)?.parentConversationId).toBeUndefined();
    await expect(
      actions.setSessionParentConversation(standalone.id, unauthorizedSession.id)
    ).rejects.toThrow();
    expect(metaRepo.getSession(standalone.id)?.parentConversationId).toBeUndefined();

    // Attach standalone under parentA.
    await actions.setSessionParentConversation(standalone.id, parentA.id);
    expect(metaRepo.getSession(standalone.id)?.parentConversationId).toBe(parentA.id);

    // Even though sessionMetaCacheAtom still has the stale pre-attach snapshot
    // (where standalone had no parent), fresh Repo ancestor loading catches the cycle.
    await expect(actions.setSessionParentConversation(parentA.id, standalone.id)).rejects.toThrow(
      /sub-conversations/i
    );
    expect(metaRepo.getSession(parentA.id)?.parentConversationId).toBeUndefined();

    // Reparent to parentB, then detach as standalone (explicit null).
    await actions.setSessionParentConversation(standalone.id, parentB.id);
    expect(metaRepo.getSession(standalone.id)?.parentConversationId).toBe(parentB.id);

    await actions.setSessionParentConversation(standalone.id, null);
    expect(metaRepo.getSession(standalone.id)?.parentConversationId).toBeNull();
  });

  it('markSessionUnread lifts unreadMessageAt on quiet Agent-consumed sessions without moving lastMessageAt', async () => {
    const quietSubtask: SessionMeta = {
      ...existingSession('quiet-subtask' as SessionId),
      lastMessageAt: 5_000,
      unreadMessageAt: null,
      lastReadAt: 5_000,
    };
    const metaRepo = createSessionMetaRepo([quietSubtask]);
    const runtime = createRuntime({ repo: metaRepo.repo });
    const actions = await renderActions(runtime, {
      docMetaCacheReady: true,
      sessionMetaCache: { [getSessionRoomId(quietSubtask.id)]: quietSubtask },
    });

    await actions.markSessionUnread(quietSubtask.id);
    expect(metaRepo.getSession(quietSubtask.id)).toMatchObject({
      lastMessageAt: 5_000,
      unreadMessageAt: 5_000,
      lastReadAt: 4_999,
    });
  });

  it('archiveSettledSessions archives in small yielding chunks, rechecks live settlement between chunks, and batches flush/cleanup per chunk', async () => {
    const settledAt = Date.parse('2026-09-01T00:00:00Z');
    const repo = await LoroRepo.create({});
    try {
      const roots: SessionMeta[] = [];
      for (let i = 0; i < 7; i++) {
        const root: SessionMeta = {
          ...existingSession(`settled-root-${i}` as SessionId),
          settledAt,
          lastMessageAt: settledAt - 10_000,
          isArchived: false,
        };
        roots.push(root);
        await repo.upsertDocMeta(getSessionRoomId(root.id), root);
      }
      // Give root 4 a contained child Tab and an unrelated opened child.
      const tab4: SessionMeta = {
        ...existingSession('settled-tab-4' as SessionId),
        parentSessionId: roots[4]!.id,
        lastMessageAt: settledAt - 10_000,
        isArchived: false,
      };
      const opened4: SessionMeta = {
        ...existingSession('settled-opened-4' as SessionId),
        openedBySessionId: roots[4]!.id,
        lastMessageAt: settledAt - 10_000,
        isArchived: false,
      };
      await repo.upsertDocMeta(getSessionRoomId(tab4.id), tab4);
      await repo.upsertDocMeta(getSessionRoomId(opened4.id), opened4);

      const flushSpy = vi.spyOn(repo, 'flush');
      const runtime = createRuntime({ repo });
      const cancelSessionsSpy = vi.spyOn(runtime.pendingSends!, 'cancelSessions');
      const actions = await renderActions(runtime, { docMetaCacheReady: true });

      const batchCallbacks: SessionId[][] = [];
      let yieldCount = 0;
      const result = await actions.archiveSettledSessions(
        roots.map((r) => ({ id: r.id, settledAt })),
        {
          chunkSize: 3,
          canArchive: (id) => id !== roots[5]!.id,
          onBatchArchived: (ids) => {
            batchCallbacks.push([...ids]);
          },
          yieldBatch: async () => {
            yieldCount += 1;
            if (yieldCount === 1) {
              // Between chunk 1 and chunk 2, root 3 receives new activity and must be skipped.
              await repo.upsertDocMeta(getSessionRoomId(roots[3]!.id), {
                lastMessageAt: settledAt + 1_000,
              });
            }
          },
        }
      );

      // 7 items with chunkSize 3 => 3 chunks => 2 yields, 3 batched flushes, 3 batched cancelSessions.
      expect(yieldCount).toBe(2);
      expect(flushSpy).toHaveBeenCalledTimes(3);
      expect(cancelSessionsSpy).toHaveBeenCalledTimes(3);
      expect(batchCallbacks).toEqual([
        [roots[0]!.id, roots[1]!.id, roots[2]!.id],
        [roots[4]!.id],
        [roots[6]!.id],
      ]);
      expect(result.firstError).toBeUndefined();
      expect(result.archived).toEqual(
        new Set([roots[0]!.id, roots[1]!.id, roots[2]!.id, roots[4]!.id, roots[6]!.id])
      );

      // Root 4's contained Tab was archived, while its opened session stayed active.
      expect((await repo.getDocMeta(getSessionRoomId(tab4.id)))?.meta.isArchived).toBe(true);
      expect((await repo.getDocMeta(getSessionRoomId(opened4.id)))?.meta.isArchived).toBe(false);
      // Root 3 (resumed mid-batch) and root 5 (filtered by canArchive) stayed active.
      expect((await repo.getDocMeta(getSessionRoomId(roots[3]!.id)))?.meta.isArchived).toBe(false);
      expect((await repo.getDocMeta(getSessionRoomId(roots[5]!.id)))?.meta.isArchived).toBe(false);
    } finally {
      await repo.destroy();
    }
  });

  it('archiveSettledSessions isolates an unauthorized session within a chunk and stops on workspace switch', async () => {
    const settledAt = Date.parse('2026-09-01T00:00:00Z');
    const repo = await LoroRepo.create({});
    try {
      const owned1: SessionMeta = {
        ...existingSession('owned-1' as SessionId),
        settledAt,
        lastMessageAt: settledAt - 10_000,
        isArchived: false,
      };
      const foreign: SessionMeta = {
        ...existingSession('foreign-1' as SessionId),
        machineId: 'machine-foreign' as MachineId,
        userId: 'other-user',
        settledAt,
        lastMessageAt: settledAt - 10_000,
        isArchived: false,
      };
      const owned2: SessionMeta = {
        ...existingSession('owned-2' as SessionId),
        settledAt,
        lastMessageAt: settledAt - 10_000,
        isArchived: false,
      };
      const laterChunk: SessionMeta = {
        ...existingSession('later-chunk' as SessionId),
        settledAt,
        lastMessageAt: settledAt - 10_000,
        isArchived: false,
      };
      for (const s of [owned1, foreign, owned2, laterChunk]) {
        await repo.upsertDocMeta(getSessionRoomId(s.id), s);
      }

      visibilityIndexOverride.current = {
        machines: new Map(),
        accessByMachineId: new Map([
          [
            'machine-1' as MachineId,
            {
              machineId: 'machine-1' as MachineId,
              ownerUserId: 'synthetic-session-account',
              sharedWithTeam: false,
              updatedAt: 1,
            },
          ],
        ]),
        isLoading: false,
      };
      const runtime = createRuntime({ repo });
      const store = createStore();
      const actions = await renderActions(runtime, { store, docMetaCacheReady: true });

      const result = await actions.archiveSettledSessions(
        [owned1, foreign, owned2, laterChunk].map((s) => ({ id: s.id, settledAt })),
        {
          chunkSize: 3,
          yieldBatch: async () => {
            // Switch workspace before chunk 2 runs.
            store.set(runtimeAtom, null);
          },
        }
      );

      expect(result.firstError).toBeDefined();
      expect(result.archived).toEqual(new Set([owned1.id, owned2.id]));
      expect((await repo.getDocMeta(getSessionRoomId(owned1.id)))?.meta.isArchived).toBe(true);
      expect((await repo.getDocMeta(getSessionRoomId(owned2.id)))?.meta.isArchived).toBe(true);
      expect((await repo.getDocMeta(getSessionRoomId(foreign.id)))?.meta.isArchived).toBe(false);
      expect((await repo.getDocMeta(getSessionRoomId(laterChunk.id)))?.meta.isArchived).toBe(false);
    } finally {
      await repo.destroy();
    }
  });

  it('archiveSessions isolates an active slow send cleanup from restoring an idle sibling and archives late tabs after async root writes', async () => {
    const repo = await LoroRepo.create({});
    try {
      const slowRoot = existingSession('slow-send-root' as SessionId);
      const idleRoot = existingSession('idle-sibling-root' as SessionId);
      const lateParentRoot = existingSession('late-tab-parent' as SessionId);
      const lateTab: SessionMeta = {
        ...existingSession('late-tab-child' as SessionId),
        parentSessionId: lateParentRoot.id,
        isArchived: false,
      };
      for (const s of [slowRoot, idleRoot, lateParentRoot]) {
        await repo.upsertDocMeta(getSessionRoomId(s.id), s);
      }

      const slowCleanupGate = createDeferred();
      const lateParentWriteGate = createDeferred();
      const baseWriter = createDirectWorkspaceWriter({
        repo,
        acquireSessionStore: vi.fn(),
        releaseSessionStoreRef: vi.fn(),
        acquirePreviewVisualCommentStore: vi.fn(),
        releasePreviewVisualCommentStoreRef: vi.fn(),
      });
      const writer = {
        ...baseWriter,
        upsertDocMeta: vi.fn(async (roomId: string, patch: Record<string, unknown>) => {
          if (roomId === getSessionRoomId(lateParentRoot.id) && patch.isArchived === true) {
            await lateParentWriteGate.promise;
          }
          await baseWriter.upsertDocMeta(roomId, patch);
        }),
      } as unknown as WorkspaceRuntime['writer'];

      const runtime = createRuntime({ repo, writer });
      vi.spyOn(runtime.pendingSends!, 'getSnapshot').mockReturnValue([
        { id: 'pending-slow', sessionId: slowRoot.id } as never,
        {
          id: 'pending-late-tab',
          sessionId: lateTab.id,
          creation: { parentSessionId: lateParentRoot.id },
        } as never,
      ]);
      vi.spyOn(runtime.pendingSends!, 'cancelSessions').mockImplementation(async (ids) => {
        const list = [...ids];
        if (list.includes(slowRoot.id)) {
          await slowCleanupGate.promise;
        }
        if (list.includes(lateParentRoot.id)) {
          // Simulate a Tab committing right as cancellation joins, before the
          // root's async archive write has completed.
          await repo.upsertDocMeta(getSessionRoomId(lateTab.id), lateTab);
        }
      });

      const actions = await renderActions(runtime, { docMetaCacheReady: true });
      const batchPromise = actions.archiveSessions([slowRoot.id, idleRoot.id, lateParentRoot.id], {
        chunkSize: 10,
      });

      // Let cancelSessions for lateParentRoot finish while its root write is still pending.
      for (let i = 0; i < 6; i++) await Promise.resolve();
      lateParentWriteGate.resolve();
      await batchPromise;

      // Restoring idleRoot must complete immediately even while slowRoot's cleanup is still pending.
      await actions.restoreSession(idleRoot.id);
      expect((await repo.getDocMeta(getSessionRoomId(idleRoot.id)))?.meta.isArchived).toBe(false);

      // Late Tab committed while root write was in flight must still be archived once both settle.
      await vi.waitFor(async () => {
        expect((await repo.getDocMeta(getSessionRoomId(lateTab.id)))?.meta.isArchived).toBe(true);
      });

      slowCleanupGate.resolve();
    } finally {
      await repo.destroy();
    }
  });
});
