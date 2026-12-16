// @vitest-environment jsdom
/**
 * The composer's selector options are built FROM the selection (the
 * `useSessionAcpSelectorContext` cycle), and the regression these tests pin
 * comes from a real session (51e236e0-b0d0-4c47-a74b-f8cfe2e97a91, 0.89.x,
 * React error #185 on open). Its stored turn preferences carry a config option
 * the agent's runtime snapshot does not report:
 *
 *   turn inputConfig: builtin/claude, mode `auto`, model `claude-fable-5[1m]`,
 *     configOptionValues `{ effort: high, fast: false }`
 *   acpRuntimeConfig (revision 1, based on that same turn): mode `auto`,
 *     model `claude-fable-5`,
 *     configOptionValues `{ effort: high, mode: auto, model: claude-fable-5 }`
 *
 * The old reconcile/apply layout-effect pair alternated on that key once per
 * render until React aborted with "Maximum update depth exceeded". The derived
 * hook stores only user edits, feeds the capability lookup from CANDIDATES,
 * and resolves the runtime-omitted key once, so this must mount and settle.
 */
import { act, useMemo } from 'react';
import { Provider, createStore } from 'jotai';
import {
  buildChatLandingDraftKey,
  updateChatLandingRunConfigDraftAtom,
} from '../src/atoms/chat-landing-draft';
import {
  sessionRunConfigDraftsAtom,
  setSessionRunConfigDraftAccountAtom,
} from '../src/atoms/session-run-config-drafts';
import type { WorkspaceRuntime } from '../src/atoms/runtime';
import { acceptSessionUserTurn } from '../src/lib/session-send-admission';
import { LoroDoc } from 'loro-crdt';
import { createConversationSession } from '../src/lib/conversation-view';
import { createSessionSendResources } from '../src/lib/session-send-resources';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  resolveSessionAcpRuntimeConfig,
  resolveSessionConversationConfig,
  resolveSessionConversationSourceFence,
  type SessionHistory,
  type SessionId,
  type AgentRoleId,
} from '@lody/shared';
import { useSessionPendingConfig } from '../src/hooks/use-session-pending-config';
import { createPendingSessionSends } from '../src/lib/session-pending-sends';
import type { AcpSessionSelectorOptionsInput } from '../src/lib/acp-session-config-selection';
import { buildAcpSelectorOptions } from '../src/components/shared/acp-selector-options';
import {
  useAcpSessionConfigSelectionState,
  useResolvedAcpSessionConfigSelection,
} from '../src/hooks/use-acp-session-config-selection';

const SESSION_ID = 'session-with-runtime-config';
const LATEST_USER_TURN_ID = 'turn-latest';

const history = [
  {
    id: LATEST_USER_TURN_ID,
    role: 'user' as const,
    inputConfig: {
      prompt: 'done',
      cliType: 'builtin',
      agentType: 'claude',
      modeId: 'auto',
      modelId: 'claude-fable-5[1m]',
      configOptionValues: { effort: 'high', fast: false },
    },
  },
];

const acpRuntimeConfig = {
  acpSessionId: 'acp-session-1',
  basedOnUserTurnId: LATEST_USER_TURN_ID,
  revision: 1,
  modeId: 'auto',
  modelId: 'claude-fable-5',
  configOptionValues: { effort: 'high', mode: 'auto', model: 'claude-fable-5' },
};

const conversationConfig = resolveSessionConversationConfig(history, []);
const runtimeConfig = resolveSessionAcpRuntimeConfig(history, [], acpRuntimeConfig);

const preferences = {
  modeId: conversationConfig.modeId,
  modelId: conversationConfig.modelId,
  configOptionValues: conversationConfig.configOptionValues,
};
const preferenceRevision = `${SESSION_ID}:${conversationConfig.sourceConfigKey ?? ''}`;
const targetKey = `${SESSION_ID}:builtin:claude`;

describe('session composer config selection wiring (#185 regression)', () => {
  let container: HTMLDivElement;
  let root: Root | undefined;
  let renderCount = 0;
  let settledModelId: string | null = null;
  let settledConfigKeys: string[] = [];

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    renderCount = 0;
    settledModelId = null;
    settledConfigKeys = [];
    catalogBuilds = 0;
  });

  afterEach(() => {
    flushSync(() => root?.unmount());
    root = undefined;
    container.remove();
  });

  let catalogBuilds = 0;

  /** The `session-chat-interface.tsx` cycle: selection → options → selection. */
  function ConfigSelectionHarness({
    framePreferences = preferences,
    frameRuntimePreferences = runtimeConfig,
  }: {
    framePreferences?: typeof preferences;
    frameRuntimePreferences?: typeof runtimeConfig;
  }) {
    renderCount += 1;
    const controller = useAcpSessionConfigSelectionState({
      enabled: true,
      targetKey,
      preferenceRevision,
      preferences: framePreferences,
      runtimePreferences: frameRuntimePreferences,
      storage: { kind: 'local', preserveUnsentUserEdits: true },
    });
    const selectorOptions = useMemo(() => {
      catalogBuilds += 1;
      return buildAcpSelectorOptions({
        cliType: 'builtin',
        agentType: 'claude',
        selectedModeId: controller.candidates.modeId,
        selectedModelId: controller.candidates.modelId,
        configOptionValues: controller.candidates.configOptionValues,
      });
    }, [controller.candidates]);
    const resolved = useResolvedAcpSessionConfigSelection(controller.selection, selectorOptions);
    settledModelId = resolved.selectedModelId;
    settledConfigKeys = Object.keys(resolved.configOptionValues).sort();
    return null;
  }

  it('reaches a stable render instead of looping the layout effect', () => {
    expect(() => {
      flushSync(() => root?.render(<ConfigSelectionHarness />));
    }).not.toThrow();
    // The runtime snapshot's values win, and its key set is final: the
    // preference-only `fast` is not re-seeded.
    expect(settledModelId).toBe('claude-fable-5');
    expect(settledConfigKeys).not.toContain('fast');
    expect(settledConfigKeys).toContain('effort');
  });
});

describe('composer configuration across attachment sends', () => {
  let container: HTMLDivElement;
  let root: Root;
  const sessionId = 'attachment-session' as SessionId;
  const otherSessionId = 'other-session' as SessionId;
  const roleId = 'synthetic-reviewer' as AgentRoleId;
  const catalog: AcpSessionSelectorOptionsInput = {
    capabilityAuthority: 'authoritative',
    modelOptions: ['default', 'chosen', 'next'].map((value) => ({ value, label: value })),
    modeOptions: ['read-only', 'agent'].map((value) => ({ value, label: value })),
    defaultModeId: 'read-only',
    defaultModelId: 'default',
    modelReasoningEfforts: undefined,
    configOptionSelectors: [
      {
        configId: 'effort',
        label: 'Effort',
        type: 'select',
        currentValue: 'low',
        options: ['low', 'high'].map((value) => ({ value, label: value })),
      },
    ],
  };
  const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  };
  const turn = (id: string, modelId = 'chosen'): SessionHistory => ({
    id,
    role: 'user',
    userId: 'synthetic-user',
    timestamp: '2026-09-30T00:00:00.000Z',
    status: 'pending',
    items: [{ type: 'text', text: 'Synthetic attachment message' }],
    inputConfig: {
      modelId,
      modeId: 'agent',
      configOptionValues: { effort: 'high' },
      agentRoleId: roleId,
      agentRoleRevision: 2,
    },
    read: false,
    fileDiff: [],
    finished: true,
  });
  let durable: SessionHistory[];
  let landed: Set<string>;
  let preparation: ReturnType<typeof deferred>;
  let shouldFail: boolean;
  let pendingSends: ReturnType<typeof createPendingSessionSends>;
  let selection: ReturnType<typeof useAcpSessionConfigSelectionState>;
  let baseline: ReturnType<typeof useSessionPendingConfig>;

  function Harness({
    currentSessionId = sessionId,
    documentReady = true,
  }: {
    currentSessionId?: SessionId;
    documentReady?: boolean;
  }) {
    const rows = currentSessionId === sessionId ? durable : [];
    baseline = useSessionPendingConfig({
      sessionId: currentSessionId,
      pendingSends,
      history: { indexOf: (id) => (landed.has(id) ? 0 : -1) },
      config: resolveSessionConversationConfig(rows),
      sourceFence: resolveSessionConversationSourceFence(rows),
      documentReady,
    });
    selection = useAcpSessionConfigSelectionState({
      enabled: documentReady || baseline.hasPendingConfig,
      targetKey: currentSessionId,
      preferenceRevision: `${currentSessionId}:${baseline.sourceFence.currentTurnKey ?? ''}`,
      preferences: baseline.config,
      runtimePreferences: baseline.hasPendingConfig
        ? null
        : resolveSessionAcpRuntimeConfig(rows, [], {
            acpSessionId: 'synthetic-runtime',
            basedOnUserTurnId: 'old',
            revision: 1,
            modelId: 'default',
          }),
      storage: { kind: 'local', preserveUnsentUserEdits: true },
    });
    const resolved = useResolvedAcpSessionConfigSelection(selection.selection, catalog);
    return (
      <output>
        {JSON.stringify({
          model: resolved.selectedModelId,
          mode: resolved.selectedModeId,
          effort: resolved.configOptionValues.effort,
          role: baseline.config.agentRoleId,
        })}
      </output>
    );
  }
  const render = (props: Parameters<typeof Harness>[0] = {}) => {
    flushSync(() => root.render(<Harness {...props} />));
  };
  const visible = () => JSON.parse(container.textContent!);
  const enqueue = (entry = turn('first'), target = sessionId) => {
    flushSync(() =>
      pendingSends.enqueue({
        id: entry.id,
        sessionId: target,
        workspaceId: 'synthetic-workspace',
        entry,
        delivery: { kind: 'history' },
        attachments: [
          {
            id: 'synthetic-attachment',
            kind: 'file',
            source: new File(['synthetic'], 'sample.txt', { type: 'text/plain' }),
          },
        ],
      })
    );
  };
  const settle = async () => {
    const completed = new Promise<void>((resolve) => {
      const unsubscribe = pendingSends.subscribe(() => {
        const sends = pendingSends.getSnapshot();
        if (sends.length && !sends.every((send) => send.error)) return;
        unsubscribe();
        resolve();
      });
    });
    await act(async () => {
      preparation.resolve();
      await completed;
    });
  };

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    durable = [];
    landed = new Set();
    preparation = deferred();
    shouldFail = false;
    pendingSends = createPendingSessionSends({
      prepare: async (send, signal) => {
        signal.addEventListener('abort', preparation.resolve, { once: true });
        await preparation.promise;
        if (signal.aborted) throw new DOMException('Canceled', 'AbortError');
        if (shouldFail) throw new Error('Synthetic preparation failure');
        return { entry: send.entry, queue: send.queue, attachments: [] };
      },
      write: async (send) => {
        landed.add(send.id);
      },
      deliver: async () => {},
    });
  });
  afterEach(() => {
    flushSync(() => root.unmount());
    pendingSends.dispose();
    container.remove();
  });

  it('shows the first frozen config even before the empty document hydrates', () => {
    enqueue();
    render({ documentReady: false });
    expect(visible()).toEqual({ model: 'chosen', mode: 'agent', effort: 'high', role: roleId });
    expect(baseline.sourceFence.currentTurnKey).toBe('turn:first');
  });

  it('bridges removal to history publication and preserves the next draft selection', async () => {
    enqueue();
    render();
    flushSync(() => selection.selectModel('next'));
    await settle();
    expect(pendingSends.hasSession(sessionId)).toBe(false);
    expect(visible().model).toBe('next');
    expect(baseline.hasPendingConfig).toBe(true);
    durable = [turn('first')];
    render();
    expect(baseline.hasPendingConfig).toBe(false);
    expect(visible().model).toBe('next');
    expect(durable[0]!.inputConfig?.modelId).toBe('chosen');
  });

  it('never flashes the default between a held send and its landed turn', async () => {
    enqueue();
    render();
    await settle();
    expect(visible().model).toBe('chosen');
    durable = [turn('first')];
    render();
    expect(baseline.hasPendingConfig).toBe(false);
    expect(visible().model).toBe('chosen');
  });

  it('takes a continuation config ahead of the previous turn runtime snapshot', async () => {
    durable = [turn('old', 'next')];
    render();
    expect(visible().model).toBe('default');
    enqueue();
    expect(visible().model).toBe('chosen');
    await settle();
    durable = [...durable, turn('first')];
    render();
    expect(visible().model).toBe('chosen');
  });

  it('keeps an explicit next-draft choice even when it equals the held model', async () => {
    enqueue();
    render();
    flushSync(() => selection.selectModel('chosen'));
    await settle();
    durable = [turn('first')];
    render();
    expect(selection.hasUserEdits).toBe(true);
    expect(visible().model).toBe('chosen');
  });

  it('keeps a failed send configuration and protects edits when it is canceled', async () => {
    enqueue();
    render();
    shouldFail = true;
    await settle();
    expect(visible().model).toBe('chosen');
    flushSync(() => selection.selectModel('next'));
    await act(async () => {
      await pendingSends.cancel('first');
    });
    expect(baseline.hasPendingConfig).toBe(false);
    expect(visible().model).toBe('next');
    expect(landed.size).toBe(0);
  });

  it('uses the last accepted local send and never imports another session config', () => {
    enqueue(turn('first'));
    enqueue(turn('second', 'next'));
    enqueue(turn('other', 'chosen'), otherSessionId);
    render();
    expect(visible().model).toBe('next');
    render({ currentSessionId: otherSessionId });
    expect(visible().model).toBe('chosen');
    render();
    expect(visible().model).toBe('next');
  });

  it('does not resurrect an old local baseline after a newer durable turn is removed', () => {
    enqueue();
    render();
    durable = [turn('remote', 'default')];
    render();
    expect(baseline.hasPendingConfig).toBe(false);
    durable = [];
    render();
    expect(visible().model).toBe('default');
  });
});

describe('existing-session run-config drafts', () => {
  const closeSendResources: Array<() => Promise<void>> = [];
  let container: HTMLDivElement;
  let root: Root;
  let store: ReturnType<typeof createStore>;
  let selection: ReturnType<typeof useAcpSessionConfigSelectionState>;
  const options: AcpSessionSelectorOptionsInput = {
    capabilityAuthority: 'authoritative',
    modeOptions: [{ value: 'agent', label: 'Agent' }],
    modelOptions: ['chosen', 'next'].map((value) => ({ value, label: value })),
    defaultModeId: 'agent',
    defaultModelId: 'chosen',
    modelReasoningEfforts: undefined,
    configOptionSelectors: [
      { configId: 'fast-mode', label: 'Fast', type: 'boolean', currentValue: false, options: [] },
    ],
  };
  function Harness({
    session = 'a',
    provider = 'codex-a',
    baseline = false,
    revision = 'old',
  }: {
    session?: string;
    provider?: string;
    baseline?: boolean;
    revision?: string;
  }) {
    selection = useAcpSessionConfigSelectionState({
      targetKey: provider,
      preferenceRevision: revision,
      preferences: { configOptionValues: { 'fast-mode': baseline } },
      runtimePreferences: { configOptionValues: { 'fast-mode': baseline } },
      storage: {
        kind: 'session-draft',
        scope: {
          accountId: 'account',
          workspaceId: 'workspace',
          sessionId: session,
        },
      },
    });
    const resolved = useResolvedAcpSessionConfigSelection(selection.selection, options);
    return <output>{String(resolved.configOptionValues['fast-mode'])}</output>;
  }
  const render = (props: Parameters<typeof Harness>[0] = {}) => {
    flushSync(() =>
      root.render(
        <Provider store={store}>
          <Harness key={props.session ?? 'a'} {...props} />
        </Provider>
      )
    );
  };
  const toggle = (value: boolean) =>
    flushSync(() => selection.selectConfigOption('fast-mode', value));
  const visible = () => container.textContent;
  const sendFixture = () => {
    const started = Promise.withResolvers<void>();
    const write = Promise.withResolvers<void>();
    const written: SessionHistory[] = [];
    const doc = new LoroDoc();
    const control = createConversationSession(doc, { sessionId: 'a' as SessionId });
    const sendResources = createSessionSendResources({
      acquire: async () =>
        ({
          getState: () => control.mirror.getState(),
          setState: control.mirror.setState.bind(control.mirror),
        }) as never,
      releaseRef: () => {},
    });
    closeSendResources.push(async () => {
      await sendResources.dispose();
      control.dispose();
      doc.free();
    });
    const entry: SessionHistory = {
      id: 'local-turn',
      role: 'user',
      userId: 'account',
      timestamp: '2026-10-07T00:00:00.000Z',
      status: 'pending',
      items: [{ type: 'text', text: 'Synthetic message' }],
      inputConfig: { ...selection.candidates },
      read: false,
      fileDiff: [],
      finished: true,
    };
    const runtime = {
      workspaceId: 'workspace',
      pendingSends: null,
      sendResources,
      repo: { getDocMeta: async () => ({ meta: { id: 'a', machineId: 'machine' } }) },
      writer: {
        appendSessionTurn: async (_session: SessionId, turn: SessionHistory) => {
          started.resolve();
          await write.promise;
          written.push(turn);
          return 'direct' as const;
        },
      },
    } as unknown as WorkspaceRuntime;
    const admit = () =>
      acceptSessionUserTurn(
        runtime,
        'a' as SessionId,
        entry,
        { kind: 'history' },
        undefined,
        undefined,
        undefined,
        selection.captureForSend(entry.inputConfig!)
      );
    return { started, write, written, entry, runtime, admit };
  };
  beforeEach(() => {
    store = createStore();
    store.set(setSessionRunConfigDraftAccountAtom, 'account');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    flushSync(() => root.unmount());
    container.remove();
    for (const close of closeSendResources.splice(0)) await close();
  });

  it('preserves Fast on and explicit off across A/B/A remounts and remote turns', () => {
    render();
    expect(store.get(sessionRunConfigDraftsAtom).size).toBe(0);
    toggle(true);
    render({ session: 'b', baseline: true });
    toggle(false);
    render({ revision: 'remote', baseline: false });
    expect(visible()).toBe('true');
    expect(selection.hasUserEdits).toBe(true);
    render({ session: 'b', baseline: true });
    expect(visible()).toBe('false');
    expect(selection.hasUserEdits).toBe(true);
  });

  it('isolates provider drafts and ignores the replaced target’s edit callback', () => {
    render();
    toggle(true);
    const editA = selection.selectConfigOption;
    render({ provider: 'codex-b' });
    expect(visible()).toBe('false');
    flushSync(() => editA('fast-mode', false));
    expect(selection.hasUserEdits).toBe(false);
    toggle(false);
    render();
    expect(visible()).toBe('true');
    render({ provider: 'codex-b', baseline: true });
    expect(visible()).toBe('false');
  });

  it('keeps model-dependent Fast edits independent per model across model switches', () => {
    render();
    toggle(true);
    expect(visible()).toBe('true');

    flushSync(() => selection.selectModel('next'));
    expect(visible()).toBe('false');

    flushSync(() => selection.selectModel('chosen'));
    expect(visible()).toBe('true');

    flushSync(() => selection.selectModel('next'));
    toggle(false);
    expect(visible()).toBe('false');
    flushSync(() => selection.selectModel('chosen'));
    expect(visible()).toBe('true');
  });

  it('consumes captured edits only after the local write succeeds, even after unmount', async () => {
    render();
    toggle(true);
    const send = sendFixture();
    const accepted = send.admit();
    await send.started.promise;
    expect(send.written).toEqual([]);
    expect(selection.hasUserEdits).toBe(true);
    render({ session: 'b' });
    await act(async () => {
      send.write.resolve();
      await expect(accepted).resolves.toBe('written');
    });
    expect(send.written).toEqual([send.entry]);
    expect(send.written[0]!.inputConfig?.configOptionValues).toEqual({ 'fast-mode': true });
    expect(store.get(sessionRunConfigDraftsAtom).size).toBe(0);
    render();
    expect(selection.hasUserEdits).toBe(false);
  });

  it('consumes only captured fields while preserving newer and same-valued edits', async () => {
    render();
    flushSync(() => {
      selection.selectMode('agent');
      selection.selectModel('chosen');
      selection.selectConfigOption('fast-mode', false);
    });
    const send = sendFixture();
    const accepted = send.admit();
    await send.started.promise;
    flushSync(() => {
      selection.selectModel('next');
      selection.selectConfigOption('fast-mode', false);
    });
    await act(async () => {
      send.write.resolve();
      await expect(accepted).resolves.toBe('written');
    });
    expect(send.written[0]!.inputConfig).toEqual({
      modeId: 'agent',
      modelId: 'chosen',
      configOptionValues: { 'fast-mode': false },
    });
    expect(selection.selection.edits).toEqual({
      model: { value: 'next' },
      configOptions: {},
      modelConfigOptions: { next: { 'fast-mode': false } },
    });
  });

  it('keeps edits when the local write rejects admission', async () => {
    render();
    toggle(true);
    const send = sendFixture();
    const accepted = send.admit();
    await send.started.promise;
    send.write.reject(new Error('Synthetic local write rejected'));
    await expect(accepted).rejects.toThrow('Synthetic local write rejected');
    expect(send.written).toEqual([]);
    expect(visible()).toBe('true');
    expect(selection.hasUserEdits).toBe(true);
  });

  it('consumes held-send edits at admission without consuming the next draft at promotion', async () => {
    render();
    toggle(true);
    const send = sendFixture();
    const preparation = Promise.withResolvers<void>();
    const pending = createPendingSessionSends({
      prepare: async (held) => {
        await preparation.promise;
        return { entry: held.entry, queue: held.queue, attachments: [] };
      },
      write: async (held) => {
        send.written.push(held.entry);
      },
      deliver: async () => {},
    });
    send.runtime.pendingSends = pending;
    try {
      await act(async () => {
        await expect(
          acceptSessionUserTurn(
            send.runtime,
            'a' as SessionId,
            send.entry,
            { kind: 'history' },
            undefined,
            undefined,
            [{ id: 'attachment', kind: 'file', source: new File(['synthetic'], 'sample.txt') }],
            selection.captureForSend(send.entry.inputConfig!)
          )
        ).resolves.toBe('pending');
      });
      expect(selection.hasUserEdits).toBe(false);
      expect(send.written).toEqual([]);
      toggle(false);
      const drained = new Promise<void>((resolve) => {
        const unsubscribe = pending.subscribe(() => {
          if (pending.hasSession('a' as SessionId)) return;
          unsubscribe();
          resolve();
        });
      });
      await act(async () => {
        preparation.resolve();
        await drained;
      });
      expect(send.written).toEqual([send.entry]);
      expect(visible()).toBe('false');
      expect(selection.hasUserEdits).toBe(true);
    } finally {
      preparation.resolve();
      pending.dispose();
    }
  });

  it('preserves landing-draft model and reasoning effort across unmount, transient null target, and async capability load', () => {
    const landingDraftKey = buildChatLandingDraftKey('account', 'workspace-a');
    const authoritative: AcpSessionSelectorOptionsInput = {
      capabilityAuthority: 'authoritative',
      modeOptions: [{ value: 'ask', label: 'Ask' }],
      modelOptions: [
        { value: 'model-alpha', label: 'Alpha' },
        { value: 'model-beta', label: 'Beta' },
      ],
      defaultModeId: 'ask',
      defaultModelId: 'model-alpha',
      modelReasoningEfforts: {
        'model-alpha': ['medium', 'high'],
        'model-beta': ['medium', 'high', 'xhigh'],
      },
      configOptionSelectors: [
        {
          configId: 'thought_level',
          category: 'thought_level',
          label: 'Reasoning effort',
          type: 'select',
          currentValue: 'medium',
          options: ['medium', 'high', 'xhigh'].map((value) => ({ value, label: value })),
        },
      ],
    };
    const provisionalEmpty: AcpSessionSelectorOptionsInput = {
      capabilityAuthority: 'provisional',
      modeOptions: [],
      modelOptions: [],
      defaultModeId: null,
      defaultModelId: null,
      modelReasoningEfforts: undefined,
      configOptionSelectors: [],
    };

    let landingHandle!: ReturnType<typeof useAcpSessionConfigSelectionState>;
    let landingResolved!: ReturnType<typeof useResolvedAcpSessionConfigSelection>;

    function LandingHarness({
      targetKey,
      selectorOptions,
      defaultEffort = 'medium',
    }: {
      targetKey: string | null;
      selectorOptions: AcpSessionSelectorOptionsInput;
      defaultEffort?: string;
    }) {
      landingHandle = useAcpSessionConfigSelectionState({
        targetKey,
        preferenceRevision: targetKey ?? 'none',
        preferences: targetKey
          ? {
              modelId: 'model-alpha',
              modelConfigOptionValues: {
                'model-alpha': { thought_level: defaultEffort },
                'model-beta': { thought_level: defaultEffort },
              },
            }
          : {},
        storage: { kind: 'landing-draft', draftKey: landingDraftKey },
      });
      landingResolved = useResolvedAcpSessionConfigSelection(
        landingHandle.selection,
        selectorOptions,
        { cliType: 'custom', agentType: 'custom-test' }
      );
      return null;
    }

    const renderLanding = (props: Parameters<typeof LandingHarness>[0]) => {
      flushSync(() =>
        root.render(
          <Provider store={store}>
            <LandingHarness {...props} />
          </Provider>
        )
      );
    };

    renderLanding({ targetKey: 'm1:a1', selectorOptions: authoritative });
    flushSync(() => {
      landingHandle.selectModel('model-beta');
      landingHandle.selectConfigOption('thought_level', 'xhigh');
    });
    expect(landingResolved.selectedModelId).toBe('model-beta');
    expect(landingResolved.configOptionValues.thought_level).toBe('xhigh');

    // Unmount (navigate to another session) and remount through transient null target + async capabilities.
    flushSync(() => root.unmount());
    root = createRoot(container);
    renderLanding({ targetKey: null, selectorOptions: provisionalEmpty });
    renderLanding({
      targetKey: 'm1:a1',
      selectorOptions: provisionalEmpty,
      defaultEffort: 'medium',
    });
    expect(landingHandle.candidates.modelId).toBe('model-beta');
    expect(landingHandle.candidates.configOptionValues.thought_level).toBe('xhigh');

    renderLanding({ targetKey: 'm1:a1', selectorOptions: authoritative, defaultEffort: 'medium' });
    expect(landingResolved.selectedModelId).toBe('model-beta');
    expect(landingResolved.configOptionValues.thought_level).toBe('xhigh');

    // Accepted send clears the landing draft cleanly.
    flushSync(() =>
      store.set(updateChatLandingRunConfigDraftAtom, {
        type: 'clear-draft',
        draftKey: landingDraftKey,
      })
    );
    expect(landingResolved.selectedModelId).toBe('model-alpha');
    expect(landingResolved.configOptionValues.thought_level).toBe('medium');
  });
});
