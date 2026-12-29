import { ScheduleRepository } from '@lody/shared/schedule-repository';
// @vitest-environment jsdom
import { scheduleDeclarationSigner } from './helpers/encrypted-dispatch-signer';
import { act, StrictMode } from 'react';
import { Provider, createStore } from 'jotai';
import { workspaceContentModeAtom } from '../src/atoms/workspace-content-mode';
import { localProbeResultAtom } from '../src/atoms/local-probe';
import { useScheduledMessageDraft } from '../src/components/schedules/use-scheduled-message';
import { useCodeCollabSessionFileProvider } from '../src/hooks/use-code-collab-session-file-provider';
import {
  MachineDetailPane,
  MachineProvidersSection,
} from '../src/components/settings/machine-detail-pane';
import { LoroRepo } from 'loro-repo';
import {
  CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
  type MachineMeta,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';
import { userAtom } from '../src/atoms';
import { setWorkspaceCloudMachinesAtom } from '../src/atoms/cloud-machines';
import { currentWorkspaceIdAtom } from '../src/atoms/workspace-context';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { initI18n } from '../src/i18n';
import {
  SessionStatusStrip,
  resolveSessionStatusStripState,
} from '../src/components/sessions/session-status-strip';
import {
  prepareScheduledMessage,
  saveScheduledMessage,
} from '../src/components/schedules/scheduled-message-write';
import type { WorkspaceRuntime } from '../src/atoms/runtime';
import { runtimeAtom } from '../src/atoms/runtime';
import { createSessionSendResources } from '../src/lib/session-send-resources';
import type { SessionAttachmentDraft } from '../src/lib/session-attachment-draft';
import { workspaceSupports } from '@lody/shared/workspace-streams-content';
import { useWorkspaceFeature } from '../src/hooks/use-workspace-feature';
import { useCodeCollabRequestedRole } from '../src/hooks/use-code-collab-requested-role';
import { TestCloudPlatformProvider } from './test-platform';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let container: HTMLDivElement;
beforeEach(async () => {
  await initI18n('en');
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

it.each(['en', 'zh_CN'])(
  'enables encrypted presence without the unavailable notice in %s',
  async (language) => {
    await initI18n(language);
    function PresenceStatus() {
      const available = useWorkspaceFeature('presence');
      return (
        <SessionStatusStrip
          state={resolveSessionStatusStripState({
            browserOnline: true,
            machineRemoved: false,
            machineOnlineStatus: 'unknown',
            presenceAvailable: available,
          })}
        />
      );
    }
    expect(workspaceSupports({ mode: 'protected' }, 'presence')).toBe(true);
    await act(async () =>
      root.render(
        <Provider store={encryptedStore()}>
          <PresenceStatus />
        </Provider>
      )
    );
    expect(container.textContent).toBe('');
  }
);

it('prepares and saves an encrypted scheduled message through the ordinary repository', async () => {
  const repo = await LoroRepo.create({});
  const workspaceId = 'workspace' as WorkspaceId;
  // An encrypted schedule runs only with its setter's host-signed declaration.
  const declarations = scheduleDeclarationSigner();
  const runtime = {
    contentMode: 'e2ee',
    workspaceId,
    repo,
    withScheduleStore: async (_id: string, write: () => Promise<unknown>) => write(),
    signScheduleDeclaration: declarations.signScheduleDeclaration,
  } as WorkspaceRuntime;
  try {
    const message = await prepareScheduledMessage({
      scheduleId: 'schedule',
      runtime,
      sessionId: 'session' as never,
      machineId: 'machine' as never,
      actorId: 'owner',
      inputBlocks: [{ type: 'text', text: 'hello' }],
      attachments: [],
      token: null,
      localMachineId: null,
      signal: new AbortController().signal,
      onAttachments: () => {},
    });
    await saveScheduledMessage({
      runtime,
      actorId: 'owner',
      scheduleId: 'reserved',
      activationId: 'activation',
      activityId: 'activity',
      create: true,
      now: 100,
      draft: {
        title: 'Hello',
        prompt: 'hello',
        message,
        trigger: { kind: 'once', at: new Date(1000).toISOString() },
        destination: { kind: 'existing_session', sessionId: 'session' },
        machineId: 'machine',
        agent: { agentConfigId: 'agent' },
        misfirePolicy: { kind: 'run_once' },
        overlapPolicy: 'queue_one',
        retryPolicy: { dispatchMaxAttempts: 5, dispatchMaxAgeMs: 86_400_000 },
      },
    });
    const repository = new ScheduleRepository(repo, workspaceId);
    expect((await repository.read('reserved'))?.message).toEqual(message);
    expect(declarations.signed.map((document) => document.message)).toEqual([message]);
    expect((await repository.list()).map((row) => row.scheduleId)).toEqual(['reserved']);
  } finally {
    await repo.destroy();
  }
});

it('retains the encrypted scheduled attachment draft when its attachment grant is unavailable', async () => {
  const resources = createSessionSendResources({
    acquire: async () => {
      throw new Error('Unexpected session acquisition');
    },
    releaseRef: () => {},
  });
  const runtime = {
    contentMode: 'e2ee',
    workspaceId: 'workspace',
    sendResources: resources,
  } as WorkspaceRuntime;
  let retained: SessionAttachmentDraft[] = [];
  try {
    await expect(
      prepareScheduledMessage({
        scheduleId: 'schedule',
        runtime,
        sessionId: 'session' as never,
        machineId: 'machine' as never,
        actorId: 'owner',
        inputBlocks: [],
        attachments: [
          {
            id: 'file',
            kind: 'file',
            source: new Blob(['private source']),
            name: 'private.txt',
            mimeType: 'text/plain',
            lastModified: 0,
          },
        ],
        token: 'synthetic-auth',
        localMachineId: null,
        signal: new AbortController().signal,
        onAttachments: (attachments) => {
          retained = attachments;
        },
      })
    ).rejects.toThrow('e2ee_attachment_unavailable');
    expect(retained[0]).toMatchObject({
      id: 'file',
      name: 'private.txt',
      error: 'e2ee_attachment_unavailable',
    });
    expect(retained[0]?.source).toBeInstanceOf(Blob);
    expect(retained[0]?.ready).toBeUndefined();
  } finally {
    await resources.dispose();
  }
});

function encryptedStore() {
  const store = createStore();
  store.set(workspaceContentModeAtom, {
    accountId: 'user',
    workspaceSlug: 'encrypted',
    workspaceId: 'workspace',
    descriptor: { contentMode: 'e2ee', contentModeVersion: 1 },
  } as never);
  return store;
}

it('keeps encrypted Code Collab available while its runtime is starting', async () => {
  function FileStatus() {
    const state = useCodeCollabSessionFileProvider({
      sessionId: 'session',
      machineId: 'remote',
      enabled: true,
    });
    return (
      <output data-status={state.status} data-provider={!!state.provider}>
        {state.message}
      </output>
    );
  }
  await act(async () =>
    root.render(
      <Provider store={encryptedStore()}>
        <FileStatus />
      </Provider>
    )
  );
  expect(container.querySelector('output')?.dataset.status).toBe('checking');
  expect(container.querySelector('output')?.dataset.provider).toBe('false');
  expect(container.textContent).not.toContain('Encrypted workspaces do not yet support');
});

it.each([false, true])(
  "keeps another owner's remote provider controls fenced despite signed RPC support (%s)",
  async (protectedRpcAvailable) => {
    const store = encryptedStore();
    store.set(runtimeAtom, {
      contentMode: 'e2ee',
      protectedRpcAvailable,
      accountId: 'user',
      workspaceId: 'workspace',
      workspaceSlug: 'encrypted',
    } as unknown as WorkspaceRuntime);
    store.set(localProbeResultAtom, { ok: true, machineId: 'local' });
    const machine = { id: 'remote', name: 'Remote machine', ownerUserId: 'another-user' };
    const config = { id: 'agent', machineId: 'remote', name: 'Release helper', env: {} };
    await act(async () =>
      root.render(
        <Provider store={store}>
          <MachineDetailPane {...({ machine, isLocal: false } as never)} />
          <MachineProvidersSection {...({ machine, configs: [config] } as never)} />
        </Provider>
      )
    );
    const notices = [...container.querySelectorAll('[role="status"]')];
    expect(notices.map((item) => item.textContent)).toEqual([
      'Encrypted workspaces do not yet support remote machine operations.',
      'Only the owner of Remote machine can add or change its Agents. Ask them, or use a machine of your own.',
    ]);
    expect(container.querySelector('li')?.textContent).toBe('Release helper');
    expect(container.querySelector('button')).toBeNull();
  }
);

it('takes the encrypted Code Collab role from the verified ledger, not the organization listing', async () => {
  let role: 'read' | 'write' = 'write';
  const listeners = new Set<() => void>();
  const store = encryptedStore();
  store.set(runtimeAtom, {
    contentMode: 'e2ee',
    protectedRpcAvailable: true,
    accountId: 'user',
    workspaceId: 'workspace',
    workspaceSlug: 'encrypted',
    protectedCodeCollabRole: {
      get: () => role,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  } as unknown as WorkspaceRuntime);
  function Role() {
    return <output>{useCodeCollabRequestedRole()}</output>;
  }
  await act(async () =>
    root.render(
      <TestCloudPlatformProvider>
        <Provider store={store}>
          <Role />
        </Provider>
      </TestCloudPlatformProvider>
    )
  );
  expect(container.textContent).toBe('write');
  role = 'read';
  await act(async () => listeners.forEach((listener) => listener()));
  expect(container.textContent).toBe('read');
});

it('shares a scheduled draft through observer replacement and preserves it after remount', async () => {
  const store = createStore();
  const session = { id: 'scheduled-observer-replacement' } as SessionMeta;
  const at = '2030-01-01T12:00:00.000Z';
  function Draft({ label }: { label: string }) {
    const state = useScheduledMessageDraft(session, null);
    return (
      <div data-observer={label}>
        <output>
          {state.at ?? 'empty'}:{String(state.saving)}:{state.repeat?.every ?? 'once'}
        </output>
        <button
          onClick={() => {
            state.apply({ at, repeat: { every: 3, unit: 'days' } });
            state.setSaving(true);
          }}
        >
          Set draft
        </button>
      </div>
    );
  }
  const renderObservers = (first: boolean, second: boolean) =>
    act(async () =>
      root.render(
        <StrictMode>
          <Provider store={store}>
            {first ? <Draft key="first" label="first" /> : null}
            {second ? <Draft key="second" label="second" /> : null}
          </Provider>
        </StrictMode>
      )
    );
  await renderObservers(true, true);
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[data-observer="first"] button')!.click()
  );
  expect([...container.querySelectorAll('output')].map((node) => node.textContent)).toEqual([
    `${at}:true:3`,
    `${at}:true:3`,
  ]);
  await renderObservers(false, true);
  await renderObservers(true, true);
  expect([...container.querySelectorAll('output')].map((node) => node.textContent)).toEqual([
    `${at}:true:3`,
    `${at}:true:3`,
  ]);
  await renderObservers(false, false);
  await renderObservers(true, false);
  expect(container.querySelector('output')!.textContent).toBe(`${at}:false:3`);
});

it('enables scheduled messages on a hosted Cloud Machine owned by a workspace service account while blocking unowned private machines', async () => {
  const store = createStore();
  const workspaceId = 'ws-1' as WorkspaceId;
  store.set(currentWorkspaceIdAtom, workspaceId);
  store.set(userAtom, { id: 'owner' } as never);
  store.set(runtimeAtom, {
    workspaceId,
    accountId: 'owner',
    contentMode: 'plaintext',
  } as unknown as WorkspaceRuntime);
  store.set(setWorkspaceCloudMachinesAtom, {
    workspaceId,
    machines: [
      {
        id: 'cm-1',
        workspaceId,
        lodyMachineId: 'cloud-1',
        displayName: 'Cloud Box',
        shape: 'm-4',
        appliedShape: 'm-4',
        lifecycleState: 'ready',
        powerState: 'asleep',
        region: 'iad',
        lastWokenAt: null,
        lastError: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  });

  const session = { id: 'sess-cloud-msg', userId: 'owner' } as SessionMeta;
  const hostedCloudMachine = {
    id: 'cloud-1',
    name: 'Cloud Box',
    ownerUserId: `svc_ws_${workspaceId}`,
    protocolCapabilities: {
      ...CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
      managedCloudSchedules: 1,
    },
  } as unknown as MachineMeta;
  const { managedCloudSchedules: _omitted, ...legacyProtocolCapabilities } =
    CURRENT_MACHINE_PROTOCOL_CAPABILITIES;
  const legacyHostedCloudMachine = {
    id: 'cloud-1',
    name: 'Cloud Box',
    ownerUserId: `svc_ws_${workspaceId}`,
    protocolCapabilities: legacyProtocolCapabilities,
  } as unknown as MachineMeta;
  const unownedPrivateMachine = {
    id: 'private-other',
    name: 'Other Mac',
    ownerUserId: 'other-user',
    protocolCapabilities: CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
  } as unknown as MachineMeta;

  function Probe({ machine }: { machine: MachineMeta }) {
    const state = useScheduledMessageDraft(session, machine);
    return <output>{state.disabledReason ?? 'enabled'}</output>;
  }

  await act(async () =>
    root.render(
      <Provider store={store}>
        <Probe machine={hostedCloudMachine} />
      </Provider>
    )
  );
  expect(container.querySelector('output')!.textContent).toBe('enabled');

  await act(async () =>
    root.render(
      <Provider store={store}>
        <Probe machine={legacyHostedCloudMachine} />
      </Provider>
    )
  );
  expect(container.querySelector('output')!.textContent).toBe(
    'Update this Cloud Machine to use schedules.'
  );

  await act(async () =>
    root.render(
      <Provider store={store}>
        <Probe machine={unownedPrivateMachine} />
      </Provider>
    )
  );
  expect(container.querySelector('output')!.textContent).not.toBe('enabled');
});
