// @vitest-environment jsdom

import { developerModeEnabledAtom, lodyAgentBetaEnabledAtom } from '@/atoms/settings';

import { act, type ComponentProps } from 'react';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toastManager } from '../src/lib/toast';
import { createRoot, type Root } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import {
  getStaticBuiltinAcpCapabilities,
  ACP_CAPABILITY_CACHE_VERSION,
  PROVIDER_SETUP_PROTOCOL_VERSION,
  getAcpCapabilityCacheKey,
  getMachineRoomId,
  machineFlockKeys,
  serializeMachineFlockKey,
  serializeCustomAcpLaunchSpec,
  type AgentConfigId,
  type AgentConfigMeta,
  type MachineId,
  type MachineViewMeta,
  type AgentConfigControlOperation,
  type MachineFlockRow,
  type WorkspaceId,
} from '@lody/shared';
import {
  cmdCreateProviderSetupAtom,
  cmdCreateAgentConfigAtom,
  cmdSubmitAgentConfigAtom,
  getAllProviderSetupsAtom,
  getAllAgentConfigAtom,
} from '../src/atoms/agents';
import { userAtom } from '../src/atoms';
import { machineMetaCacheAtom } from '../src/atoms/doc-meta';
import { setMachineFlockRowsForMachineAtom } from '../src/atoms/machine-flock';
import { runtimeAtom, type WorkspaceRuntime } from '../src/atoms/runtime';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } from '../src/atoms/workspace-context';
import { setWorkspaceCloudMachinesAtom } from '../src/atoms/cloud-machines';
import { setLodyPresenceStatesAtom } from '../src/atoms/presence';
import { getLodyMachinePresenceKey, type LodyPresenceInstanceId } from '@lody/shared';
import {
  AgentConfigDialog,
  buildCreateFormFromLinkTarget,
  type AgentConfigDialogMode,
  type AgentConfigSubmitPayload,
  listAddableProviders,
} from '../src/components/settings/agent-config-dialog';
import i18next from 'i18next';
import { initI18n } from '../src/i18n';
import { workspaceContentModeAtom } from '../src/atoms/workspace-content-mode';
import { localProbeResultAtom } from '../src/atoms/local-probe';
import { Tooltip } from '@lody/ui/tooltip';
import { MachineAgentStore } from '../../../apps/cli/src/lib/machine-agent-store';

const machineId = 'machine-test' as MachineId;
const claudeConfigId = 'claude-config' as AgentConfigId;
const kimiConfigId = 'kimi-config' as AgentConfigId;
type RefreshCapabilities = ComponentProps<typeof AgentConfigDialog>['onRefreshCapabilities'];

/** Owns its Agents; every other capability is absent unless named. */
const createMachine = (
  name: string,
  protocolCapabilities?: MachineViewMeta['protocolCapabilities']
): MachineViewMeta => ({
  id: machineId,
  name,
  cliVersion: '0.44.0',
  os: 'macOS',
  sessions: [],
  raceLimits: {},
  protocolCapabilities: { machineAgentConfig: 1, ...protocolCapabilities },
  acpCapabilities: {
    [getAcpCapabilityCacheKey(claudeConfigId)]: {
      cliType: 'builtin',
      agentType: 'claude',
      cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
      sourceVersion: 'claude-code@1.0.0',
      modes: [],
      models: [],
      configOptions: [],
      availableCommands: [],
      fetchedAt: Date.now(),
    },
  },
});

/** A machine whose cached capabilities expose title-eligible config options. */
const createTitleConfigMachine = (): MachineViewMeta => ({
  ...createMachine('Kimi workstation'),
  acpCapabilities: {
    [getAcpCapabilityCacheKey(kimiConfigId)]: {
      cliType: 'builtin',
      agentType: 'kimi',
      cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
      sourceVersion: 'kimi-code@1.0.0',
      // Builtin Kimi is the one agent the dialog holds to an authoritative
      // (real runtime probe) cache entry before it renders config selectors.
      provenance: 'runtime',
      modes: [],
      models: [],
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'kimi-k2',
          options: [
            { value: 'kimi-k2', name: 'Kimi K2' },
            { value: 'kimi-k2-turbo', name: 'Kimi K2 Turbo' },
          ],
        },
        {
          id: 'reasoning_effort',
          name: 'Reasoning effort',
          category: 'thought_level',
          type: 'select',
          currentValue: 'ultra',
          options: [
            { value: 'low', name: 'low' },
            { value: 'medium', name: 'medium' },
            { value: 'max', name: 'max' },
            { value: 'ultra', name: 'ultra' },
          ],
        },
      ],
      // The title model's ladder omits `ultra`, so a stored `ultra` effort is
      // invalid for it and must normalize to the selector's current value.
      // Codex resolves its ladder through a dedicated branch; every other agent
      // goes through this map.
      modelReasoningEfforts: { 'kimi-k2-turbo': ['low', 'medium'] },
      availableCommands: [],
      fetchedAt: Date.now(),
    },
  },
});

const createBuiltinConfig = (overrides: Partial<AgentConfigMeta> = {}): AgentConfigMeta =>
  ({
    id: kimiConfigId,
    machineId,
    name: 'Kimi',
    description: undefined,
    cliType: 'builtin',
    agentType: 'kimi',
    env: {},
    ...overrides,
  }) as AgentConfigMeta;

const getOptionButtons = (): HTMLButtonElement[] =>
  Array.from(document.body.querySelectorAll<HTMLButtonElement>('button[role="option"]'));

const getSelectedOption = (): HTMLButtonElement | undefined =>
  getOptionButtons().find((button) => button.getAttribute('aria-selected') === 'true');

const getOptionByText = (text: string): HTMLButtonElement => {
  const option = getOptionButtons().find((button) => button.textContent?.includes(text));
  if (!option) {
    throw new Error(`Expected option containing text "${text}"`);
  }
  return option;
};

const getTitleModelOptionByText = (text: string): HTMLElement => {
  const option = Array.from(document.body.querySelectorAll<HTMLElement>('[role="option"]')).find(
    (element) => element.textContent?.includes(text)
  );
  if (!option) {
    throw new Error(`Expected title model option containing text "${text}"`);
  }
  return option;
};

const setNativeTextAreaValue = (element: HTMLTextAreaElement, value: string): void => {
  const valueSetter = Object.getOwnPropertyDescriptor(
    window.HTMLTextAreaElement.prototype,
    'value'
  )?.set;
  valueSetter?.call(element, value);
  element.dispatchEvent(new Event('input', { bubbles: true }));
};

const setNativeInputValue = (element: HTMLInputElement, value: string): void => {
  const valueSetter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    'value'
  )?.set;
  valueSetter?.call(element, value);
  element.dispatchEvent(new Event('input', { bubbles: true }));
};

const agentDirectories: string[] = [];
const createAgentStore = () => {
  const directory = mkdtempSync(join(tmpdir(), 'lody-dialog-store-'));
  agentDirectories.push(directory);
  return new MachineAgentStore({ file: join(directory, 'agents.json'), machineId, now: () => 1 });
};
/** What the machine does once the new Agent's runtime answered. */
const finishSetup = (
  agents: MachineAgentStore,
  setup: { id: AgentConfigId; config: AgentConfigMeta }
) => {
  agents.flock.set(machineFlockKeys.agentConfig(setup.id), setup.config);
  agents.flock.delete(machineFlockKeys.providerSetup(setup.id));
  agents.flock.commit();
};

describe('AgentConfigDialog', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;
  let store: ReturnType<typeof createStore>;

  beforeEach(async () => {
    store = createStore();
    store.set(localProbeResultAtom, { ok: true, machineId });
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
    await initI18n('en');
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    if (root) {
      act(() => root?.unmount());
    }
    root = undefined;
    container?.remove();
    container = undefined;
    document.body.innerHTML = '';
    for (const directory of agentDirectories.splice(0))
      rmSync(directory, { recursive: true, force: true });
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const renderDialog = async (
    mode: AgentConfigDialogMode,
    machine: MachineViewMeta,
    onSubmit: ComponentProps<typeof AgentConfigDialog>['onSubmit'] = vi.fn(async () => undefined),
    binary:
      | ComponentProps<typeof AgentConfigDialog>['onCheckBinaryStatus']
      | Pick<
          ComponentProps<typeof AgentConfigDialog>,
          'onCheckBinaryStatus' | 'onInstallBinary'
        > = vi.fn(async () => ({ status: 'installed' as const })),
    onRefreshCapabilities: RefreshCapabilities = async (args) => ({
      type: 'machine/acp-capabilities-refresh_response' as const,
      machineId: args.machineId,
      configId: args.configId,
      cliType: 'builtin',
      agentType: 'codex',
      success: true,
    }),
    onScanPiExtensions?: ComponentProps<typeof AgentConfigDialog>['onScanPiExtensions'],
    onOpenChange = vi.fn(),
    existingConfigs?: AgentConfigMeta[],
    onReopen?: ComponentProps<typeof AgentConfigDialog>['onReopen']
  ) => {
    await act(async () => {
      root?.render(
        <Provider store={store}>
          <Tooltip.Provider>
            <AgentConfigDialog
              open
              onOpenChange={onOpenChange}
              mode={mode}
              machine={machine}
              existingConfigs={existingConfigs}
              onSubmit={onSubmit}
              onReopen={onReopen}
              onRefreshCapabilities={onRefreshCapabilities}
              {...(typeof binary === 'function' ? { onCheckBinaryStatus: binary } : binary)}
              onScanPiExtensions={onScanPiExtensions}
            />
          </Tooltip.Provider>
        </Provider>
      );
    });
  };

  const owned = { machineAgentConfig: 1 } as MachineViewMeta['protocolCapabilities'];
  it.each([
    ['e2ee', 'another member', 'fixture-member', owned, 'Only the owner of Remote fixture'],
    ['e2ee', 'an older machine', 'fixture-owner', undefined, 'Update Lody on Remote fixture'],
    ['e2ee', 'an offline machine', 'fixture-owner', owned, 'Remote fixture is offline'],
    ['plaintext', 'another member', 'fixture-member', owned, 'Only the owner of Remote fixture'],
    ['plaintext', 'an older machine', 'fixture-owner', undefined, 'Update Lody on Remote fixture'],
    ['plaintext', 'an offline machine', 'fixture-owner', owned, 'Remote fixture is offline'],
  ] as const)(
    'explains in a workspace (%s) why %s cannot be managed before any write or probe',
    async (contentMode, _name, accountId, protocolCapabilities, reason) => {
      store.set(userAtom, { id: accountId } as never);
      store.set(workspaceContentModeAtom, {
        accountId: 'fixture-owner',
        workspaceSlug: 'encrypted-fixture',
        workspaceId: 'encrypted-fixture',
        descriptor: { contentMode, contentModeVersion: 1 },
      } as never);
      store.set(runtimeAtom, {
        contentMode,
        protectedRpcAvailable: contentMode === 'e2ee',
        accountId: 'fixture-owner',
        workspaceId: 'encrypted-fixture',
        workspaceSlug: 'encrypted-fixture',
      } as unknown as WorkspaceRuntime);
      store.set(localProbeResultAtom, { ok: true, machineId: 'fixture-local' });
      const effects: string[] = [];
      await renderDialog(
        {
          kind: 'create',
          initialForm: {
            name: 'Synthetic agent',
            cliType: 'custom',
            agentType: 'custom',
            customCommandLine: 'fixture-agent --acp',
          },
        },
        { ...createMachine('Remote fixture'), protocolCapabilities, ownerUserId: 'fixture-owner' },
        async () => {
          effects.push('write');
        },
        async () => {
          effects.push('binary probe');
          return { status: 'installed' as const };
        },
        async () => {
          effects.push('capability probe');
          throw new Error('unexpected probe');
        }
      );
      expect(document.body.textContent).toContain(reason);
      expect(document.querySelector('#custom-acp-command')).toBeNull();
      expect(
        Array.from(document.querySelectorAll('button')).some(
          (button) => button.textContent?.trim() === 'Create'
        )
      ).toBe(false);
      expect(effects).toEqual([]);
    }
  );

  it('keeps the encrypted same-machine provider form usable through its existing local callbacks', async () => {
    store.set(workspaceContentModeAtom, {
      accountId: 'fixture-owner',
      workspaceSlug: 'encrypted-fixture',
      workspaceId: 'encrypted-fixture',
      descriptor: { contentMode: 'e2ee', contentModeVersion: 1 },
    } as never);
    store.set(localProbeResultAtom, { ok: true, machineId });
    const saved: AgentConfigSubmitPayload[] = [];
    const transitions: boolean[] = [];
    await renderDialog(
      { kind: 'edit', config: createBuiltinConfig() },
      { ...createTitleConfigMachine(), protocolCapabilities: owned },
      async (payload) => {
        saved.push(payload);
      },
      undefined,
      undefined,
      undefined,
      (open: boolean) => {
        transitions.push(open);
      }
    );
    await act(async () => {
      getPrimaryAction('Save').click();
    });
    expect(saved.map((payload) => payload.id)).toEqual([kimiConfigId]);
    expect(transitions).toEqual([false]);
    expect(document.body.textContent).not.toContain('Encrypted workspaces do not yet support');
  });

  describe('an Agent stored on its machine', () => {
    const customConfig: AgentConfigMeta = {
      id: claudeConfigId,
      machineId,
      name: 'Stored agent',
      description: undefined,
      cliType: 'custom',
      agentType: 'custom-stored',
      customAcp: { command: 'fixture-agent' },
      env: {},
    };
    const buttonNamed = (label: string) =>
      Array.from(document.querySelectorAll('button')).find(
        (button) => button.getAttribute('aria-label') === label
      );
    const testedMachine = (): MachineViewMeta => {
      const machine = createMachine('Stored');
      const key = getAcpCapabilityCacheKey(claudeConfigId);
      return {
        ...machine,
        acpCapabilities: {
          [key]: {
            ...machine.acpCapabilities![key]!,
            cliType: 'custom',
            agentType: 'custom-stored',
            sourceVersion: 'custom:',
          },
        },
      };
    };

    it.each(['unfinished', 'finished'] as const)(
      'saves a correction made after testing a new builtin whose setup is %s',
      async (progress) => {
        const agents = createAgentStore();
        const workspaceId = 'workspace-owned' as WorkspaceId;
        store.set(runtimeAtom, {
          contentMode: 'e2ee',
          workspaceId,
          workspaceSlug: 'workspace-owned',
          requestMachineAgentConfig: async (
            _machineId: MachineId,
            operation: AgentConfigControlOperation
          ) => agents.control(structuredClone(operation)),
          getMachineAcpBinaryProgress: () => null,
          subscribeMachineAcpBinaryProgress: () => () => {},
        } as unknown as WorkspaceRuntime);
        store.set(currentWorkspaceIdAtom, workspaceId);
        store.set(currentWorkspaceSlugAtom, 'workspace-owned');
        const closed: boolean[] = [];
        await renderDialog(
          {
            kind: 'create',
            initialForm: { name: 'First name', cliType: 'builtin', agentType: 'codex' },
          },
          createMachine('Workstation', { providerSetup: PROVIDER_SETUP_PROTOCOL_VERSION }),
          ({ backgroundSetup, edit, ...config }) =>
            store.set(cmdSubmitAgentConfigAtom, {
              config: { ...config, machineId } as AgentConfigMeta,
              isNew: true,
              setup: backgroundSetup,
              edit,
            }),
          undefined,
          undefined,
          undefined,
          (open: boolean) => closed.push(open)
        );
        const rename = async (name: string) =>
          act(async () => {
            setNativeInputValue(
              document.querySelector<HTMLInputElement>('#agent-config-name')!,
              name
            );
          });
        await act(async () => buttonNamed('Test agent capabilities')!.click());
        const [prepared] = [...agents.flock.scan({ prefix: ['providerSetup'] })];
        const setup = prepared!.value as { id: AgentConfigId; config: AgentConfigMeta };
        expect(setup.config.name).toBe('First name');
        if (progress === 'finished') finishSetup(agents, setup);
        await rename('Second name');
        await rename('Corrected name');
        await act(async () => getPrimaryAction('Create').click());
        expect(closed).toEqual([false]);
        const family = progress === 'finished' ? 'agentConfig' : 'providerSetup';
        const rows = [...agents.flock.scan()].filter((row) => row.value !== undefined);
        expect(rows.map((row) => row.key)).toEqual([[family, setup.id]]);
        expect(JSON.stringify(rows[0]!.value)).toContain('Corrected name');
        expect(store.get(getAllAgentConfigAtom).map((config) => config.name)).toEqual(
          progress === 'finished' ? ['Corrected name'] : []
        );
      }
    );

    it('keeps stored values it cannot show until the owner removes them', async () => {
      const saved: AgentConfigSubmitPayload[] = [];
      await renderDialog(
        {
          kind: 'edit',
          config: customConfig,
          edit: { revision: 3, keepEnv: ['API_KEY', 'OLD_TOKEN', 'SERVICE_BASE_URL'] },
        },
        testedMachine(),
        async (payload) => {
          saved.push(payload);
        }
      );
      const section = Array.from(document.querySelectorAll('button')).find((button) =>
        button.textContent?.includes('Environment variables')
      )!;
      expect(section.textContent).toContain('3');
      await act(async () => section.click());
      expect(document.body.textContent).toContain('API_KEY');
      expect(document.body.textContent).toContain('SERVICE_BASE_URL');
      expect(document.body.textContent).toContain('=••••••');
      expect(document.body.textContent).toContain('Add or replace');
      expect(document.body.textContent).not.toContain('example.com');
      expect(buttonNamed('Copy')).toBeUndefined();
      expect(buttonNamed('Copy entered variables')).toBeUndefined();

      const storedCode = Array.from(document.querySelectorAll('code')).find(
        (el) => el.textContent === 'SERVICE_BASE_URL'
      )!;
      const envTextArea = Array.from(document.querySelectorAll('textarea')).at(-1)!;
      expect(envTextArea.value).toBe('');
      expect(envTextArea.placeholder).toBe('KEY=VALUE');
      expect(envTextArea.getAttribute('spellcheck')).toBe('false');
      expect(envTextArea.getAttribute('autocomplete')).toBe('off');
      const storedClasses = new Set(storedCode.className.split(/\s+/).filter(Boolean));
      const textareaClasses = envTextArea.className.split(/\s+/).filter(Boolean);
      const sharedTypographyClasses = textareaClasses.filter((cls) => storedClasses.has(cls));
      expect(sharedTypographyClasses.length).toBeGreaterThanOrEqual(5);

      await act(async () => buttonNamed('Remove OLD_TOKEN')!.click());
      expect(document.body.textContent).toContain('OLD_TOKEN');
      expect(document.body.textContent).toContain('Will be removed');
      expect(section.textContent).toContain('2');

      await act(async () => buttonNamed('Restore OLD_TOKEN')!.click());
      expect(document.body.textContent).not.toContain('Will be removed');
      expect(section.textContent).toContain('3');

      await act(async () => buttonNamed('Remove OLD_TOKEN')!.click());
      await act(async () => getPrimaryAction('Save').click());
      expect(saved).toHaveLength(1);
      expect(saved[0]).toMatchObject({
        env: {},
        edit: { revision: 3, keepEnv: ['API_KEY', 'SERVICE_BASE_URL'] },
      });
    });

    it('lets the owner prepare, undo, or submit a replacement for a stored env value', async () => {
      const saved: AgentConfigSubmitPayload[] = [];
      await renderDialog(
        {
          kind: 'edit',
          config: customConfig,
          edit: { revision: 3, keepEnv: ['API_KEY', 'SERVICE_BASE_URL'] },
        },
        testedMachine(),
        async (payload) => {
          saved.push(payload);
        }
      );
      const section = Array.from(document.querySelectorAll('button')).find((button) =>
        button.textContent?.includes('Environment variables')
      )!;
      await act(async () => section.click());
      const envTextArea = Array.from(document.querySelectorAll('textarea')).at(-1)!;

      await act(async () => buttonNamed('Replace API_KEY')!.click());
      expect(envTextArea.value).toBe('API_KEY=');
      expect(document.activeElement).toBe(envTextArea);
      expect(envTextArea.selectionStart).toBe('API_KEY='.length);
      expect(envTextArea.selectionEnd).toBe('API_KEY='.length);
      expect(document.body.textContent).toContain('Replacing');
      expect(section.textContent).toContain('2');
      expect(buttonNamed('Copy entered variables')).toBeDefined();

      await act(async () => buttonNamed('Undo replacing API_KEY')!.click());
      expect(envTextArea.value).toBe('');
      expect(document.body.textContent).not.toContain('Replacing');
      expect(buttonNamed('Copy entered variables')).toBeUndefined();

      await act(async () => buttonNamed('Replace API_KEY')!.click());
      await act(async () => {
        setNativeTextAreaValue(envTextArea, 'API_KEY=sk-new');
      });
      expect(document.body.textContent).toContain('Replacing');
      expect(section.textContent).toContain('2');

      await act(async () => getPrimaryAction('Save').click());
      expect(saved).toHaveLength(1);
      expect(saved[0]).toMatchObject({
        env: { API_KEY: 'sk-new' },
        edit: { revision: 3, keepEnv: ['API_KEY', 'SERVICE_BASE_URL'] },
      });
    });

    it('continues from the revision its own earlier save produced', async () => {
      const saved: AgentConfigSubmitPayload[] = [];
      await renderDialog(
        { kind: 'edit', config: customConfig, edit: { revision: 3, keepEnv: [] } },
        testedMachine(),
        async (payload) => {
          saved.push(payload);
          return 4;
        }
      );
      await act(async () => buttonNamed('Ready')!.click());
      const name = Array.from(document.querySelectorAll('input')).find(
        (input) => input.value === 'Stored agent'
      )!;
      await act(async () => setNativeInputValue(name, 'Renamed'));
      await act(async () => getPrimaryAction('Save').click());
      expect(saved.map((payload) => [payload.name, payload.edit?.revision])).toEqual([
        ['Stored agent', 3],
        ['Renamed', 4],
      ]);
    });

    it('closes on save and reopens with the edits when the machine refuses them', async () => {
      const save = Promise.withResolvers<number>();
      const onOpenChange = vi.fn();
      const reopened: AgentConfigDialogMode[] = [];
      const show = (
        mode: AgentConfigDialogMode,
        onSubmit: ComponentProps<typeof AgentConfigDialog>['onSubmit']
      ) =>
        renderDialog(
          mode,
          testedMachine(),
          onSubmit,
          undefined,
          undefined,
          undefined,
          onOpenChange,
          undefined,
          (next) => {
            reopened.push(next);
            return true;
          }
        );
      const nameInput = (value: string) =>
        Array.from(document.querySelectorAll('input')).find((input) => input.value === value);
      await show(
        { kind: 'edit', config: customConfig, edit: { revision: 3, keepEnv: [] } },
        () => save.promise
      );
      await act(async () => setNativeInputValue(nameInput('Stored agent')!, 'Renamed'));
      const addToast = vi.spyOn(toastManager, 'add');
      await act(async () => getPrimaryAction('Save').click());
      expect(onOpenChange).toHaveBeenLastCalledWith(false);

      await act(async () => save.reject(new Error('machine offline')));
      const failure = addToast.mock.lastCall?.[0];
      addToast.mockRestore();
      await act(async () => failure?.actionProps?.onClick?.({} as never));
      const retried: AgentConfigSubmitPayload[] = [];
      await show(reopened[0]!, async (payload) => {
        retried.push(payload);
      });
      expect(nameInput('Renamed')).toBeTruthy();
      expect(document.querySelector('[role="alert"]')).not.toBeNull();
      await act(async () => getPrimaryAction('Save').click());
      expect(retried.map((payload) => [payload.id, payload.name, payload.edit?.revision])).toEqual([
        [customConfig.id, 'Renamed', 3],
      ]);
    });

    it('accepts a stored DeepSeek key and endpoint without asking for them again', async () => {
      const saved: AgentConfigSubmitPayload[] = [];
      await renderDialog(
        {
          kind: 'edit',
          config: {
            ...customConfig,
            cliType: 'builtin',
            agentType: 'deepseek',
            customAcp: undefined,
            env: {},
          },
          edit: { revision: 1, keepEnv: ['DEEPSEEK_API_KEY', 'DEEPSEEK_BASE_URL'] },
        },
        createMachine('Stored'),
        async (payload) => {
          saved.push(payload);
        }
      );
      expect(document.querySelector<HTMLInputElement>('#deepseek-api-key')?.value).toBe('');
      expect(document.body.textContent).toContain('Saved (hidden)');
      expect(document.querySelector<HTMLInputElement>('#deepseek-endpoint')).toBeNull();
      expect(document.querySelector('[role="tab"]')).toBeNull();
      const saveButton = getPrimaryAction('Save');
      expect(saveButton.disabled).toBe(false);
      await act(async () => saveButton.click());
      expect(saved[0]?.edit?.keepEnv).toEqual(['DEEPSEEK_API_KEY', 'DEEPSEEK_BASE_URL']);
      expect(saved[0]?.env).not.toHaveProperty('DEEPSEEK_API_KEY');
      expect(saved[0]?.env).not.toHaveProperty('DEEPSEEK_BASE_URL');

      // Clicking Change exposes the endpoint mode tabs and lets the owner revert to Keep current.
      await act(async () => buttonNamed('Change API endpoint')!.click());
      expect(document.body.textContent).toContain('Replacing saved endpoint');
      const keepStoredButton = Array.from(document.querySelectorAll('button')).find(
        (button) => button.textContent?.trim() === 'Keep current'
      )!;
      await act(async () => keepStoredButton.click());
      expect(document.body.textContent).toContain('Saved (hidden)');
      expect(document.querySelector('[role="tab"]')).toBeNull();

      // Replacing with a new custom URL requires a valid URL and replaces DEEPSEEK_BASE_URL.
      await act(async () => buttonNamed('Change API endpoint')!.click());
      await selectTab('Custom endpoint');
      const endpointInput = document.querySelector<HTMLInputElement>('#deepseek-endpoint');
      expect(endpointInput?.value).toBe('');
      expect(endpointInput?.placeholder).toBe('https://example.com');
      expect(getPrimaryAction('Save').disabled).toBe(true);

      await act(async () => {
        setNativeInputValue(endpointInput!, 'https://llm.example.com/v1');
      });
      expect(getPrimaryAction('Save').disabled).toBe(false);
      await act(async () => getPrimaryAction('Save').click());
      expect(saved[1]?.env).toEqual({ DEEPSEEK_BASE_URL: 'https://llm.example.com/v1' });

      // Switching to official replaces DEEPSEEK_BASE_URL with the official endpoint.
      await selectTab('DeepSeek official');
      await act(async () => getPrimaryAction('Save').click());
      expect(saved[2]?.env).toEqual({ DEEPSEEK_BASE_URL: 'https://api.deepseek.com/anthropic' });
    });
  });

  it('preserves managed Codex identity and disables editing on a downgraded machine', async () => {
    const saved: AgentConfigSubmitPayload[] = [];
    await renderDialog(
      {
        kind: 'edit',
        config: {
          id: 'managed-codex' as AgentConfigId,
          machineId,
          name: 'Work Codex',
          cliType: 'builtin',
          agentType: 'codex',
          env: {},
          codexAuth: { mode: 'chatgpt', profileId: '937c8a40-0e27-4d44-9716-0eb60b26a195' },
        },
      },
      createMachine('Old machine'),
      async (payload) => {
        saved.push(payload);
      }
    );
    const save = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent === 'Save'
    );
    expect(save?.disabled).toBe(true);
    await act(async () => {
      save?.click();
    });
    expect(saved).toEqual([]);
  });

  it('allows in-place re-authentication for managed ChatGPT while keeping account mode locked', async () => {
    await renderDialog(
      {
        kind: 'edit',
        config: {
          id: 'managed-chatgpt' as AgentConfigId,
          machineId,
          name: 'Work Codex',
          cliType: 'builtin',
          agentType: 'codex',
          env: {},
          codexAuth: { mode: 'chatgpt', profileId: '937c8a40-0e27-4d44-9716-0eb60b26a195' },
        },
      },
      createMachine('Workstation', { codexAuthProfiles: 1, acpAuthenticationInteractions: 2 })
    );

    expect(document.body.textContent).toContain(
      'This provider is bound to an isolated account. Sign in again below to refresh its credentials, or add a new provider to switch account modes.'
    );
    expect(findSignInAgainButton()).toBeDefined();
    const defaultTab = Array.from(document.querySelectorAll('[role=tab]')).find(
      (tab) => tab.textContent === 'Machine default'
    ) as HTMLElement | undefined;
    expect(
      defaultTab?.getAttribute('aria-disabled') === 'true' ||
        defaultTab?.hasAttribute('data-disabled') ||
        (defaultTab as HTMLButtonElement | undefined)?.disabled === true
    ).toBe(true);
    expect(document.querySelector('#builtin-runtime-path')).toBeNull();
  });

  it('shows managed Codex endpoint choices only for capable machines and never saves a key in the form', async () => {
    const saved: AgentConfigSubmitPayload[] = [];
    await renderDialog(
      { kind: 'create', initialForm: { name: 'Relay', cliType: 'builtin', agentType: 'codex' } },
      createMachine('New machine', { codexAuthProfiles: 1, providerSetup: 1 }),
      async (payload) => {
        saved.push(payload);
      }
    );
    const custom = Array.from(document.querySelectorAll('[role=tab]')).find(
      (tab) => tab.textContent === 'Custom API'
    ) as HTMLElement | undefined;
    expect(custom).toBeDefined();
    await act(async () => {
      custom?.click();
    });
    const endpoint = document.querySelector<HTMLInputElement>('#codex-base-url');
    expect(endpoint?.value).toBe('https://api.openai.com/v1');
    expect(document.querySelector('input[type=password]')).toBeNull();
    const create = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent === 'Create'
    );
    await act(async () => {
      create?.click();
    });
    expect(saved[0]?.codexAuth).toMatchObject({
      mode: 'api-key',
      baseUrl: 'https://api.openai.com/v1',
    });
    expect(saved[0]?.env).toEqual({});
  });

  it('scans Pi without publishing or enabling candidates, then saves only selected paths', async () => {
    const saved: AgentConfigSubmitPayload[] = [];
    const mode: AgentConfigDialogMode = {
      kind: 'edit',
      config: {
        id: 'pi-config' as AgentConfigId,
        machineId,
        name: 'Pi',
        cliType: 'builtin',
        agentType: 'pi',
        env: {},
      },
    };
    const scan = async () => ({
      success: true as const,
      discovery: {
        version: 1 as const,
        agentDir: '/fixture/pi',
        warnings: [],
        extensions: [{ path: '/fixture/plugin.ts', name: 'Plugin', source: 'directory' as const }],
      },
    });
    await renderDialog(
      mode,
      createMachine('Pi machine', { piExtensions: 1 }),
      vi.fn(async (payload: AgentConfigSubmitPayload) => {
        saved.push(payload);
      }),
      undefined,
      undefined,
      scan
    );
    const button = (text: string) =>
      Array.from(document.querySelectorAll('button')).find((node) => node.textContent === text)!;
    await act(async () => {
      button('Scan extensions').click();
    });
    const field = document.querySelector('[aria-label="Pi extensions"]')!;
    expect(field.textContent).toContain('/fixture/pi');
    expect(field.querySelector('[role="checkbox"]')?.getAttribute('aria-checked')).toBe('false');
    expect(saved).toEqual([]);
    await act(async () => {
      (field.querySelector('[role="checkbox"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      button('Rescan').click();
    });
    expect(field.querySelector('[role="checkbox"]')?.getAttribute('aria-checked')).toBe('true');
    await act(async () => {
      getPrimaryAction('Save').click();
    });
    expect(saved.at(-1)?.runtimeOverrides).toEqual({ piExtensions: ['/fixture/plugin.ts'] });
    await act(async () => {
      (field.querySelector('[role="checkbox"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      getPrimaryAction('Save').click();
    });
    expect(saved.at(-1)?.runtimeOverrides).toBeUndefined();
  });

  it('verifies edited Pi selections before closing, rejects stale results, and retries failures', async () => {
    const saved: AgentConfigSubmitPayload[] = [];
    const closed: boolean[] = [];
    const probes: { paths: string[]; finish: (success: boolean) => void }[] = [];
    await renderDialog(
      {
        kind: 'edit',
        config: {
          id: 'pi-edit' as AgentConfigId,
          machineId,
          name: 'Pi',
          cliType: 'builtin',
          agentType: 'pi',
          runtimeOverrides: { piExtensions: ['/fixture/plugin.ts'] },
        },
      },
      createMachine('Pi machine', {
        piExtensions: 1,
        providerSetup: PROVIDER_SETUP_PROTOCOL_VERSION,
      }),
      vi.fn(async (payload: AgentConfigSubmitPayload) => {
        saved.push(payload);
      }),
      undefined,
      (args) =>
        new Promise((resolve) => {
          probes.push({
            paths: saved.at(-1)?.runtimeOverrides?.piExtensions ?? [],
            finish: (success) =>
              resolve({
                type: 'machine/acp-capabilities-refresh_response',
                machineId: args.machineId,
                configId: args.configId,
                cliType: 'builtin',
                agentType: 'pi',
                success,
                ...(success ? {} : { error: 'Synthetic extension failure' }),
              }),
          });
        }),
      undefined,
      (open) => closed.push(open)
    );
    const toggle = () =>
      (
        document.querySelector(
          '[aria-label="Pi extensions"] [role="checkbox"]'
        ) as HTMLButtonElement
      ).click();
    // Removing the last extension still needs a new plain catalog.
    await act(async () => {
      toggle();
    });
    await act(async () => {
      getPrimaryAction('Save').click();
    });
    expect(probes.map((probe) => probe.paths)).toEqual([[]]);
    expect(saved.at(-1)?.backgroundSetup).toBeUndefined();
    expect(closed).toEqual([]);
    // Add a different extension before the old probe answers.
    await act(async () => {
      setNativeInputValue(
        document.querySelector('input[aria-label="Extension path"]')!,
        '/fixture/other.ts'
      );
    });
    await act(async () => {
      Array.from(document.querySelectorAll('button'))
        .find((button) => button.textContent === 'Add path')!
        .click();
    });
    await act(async () => {
      probes[0]!.finish(true);
    });
    expect(closed).toEqual([]);
    await act(async () => {
      getPrimaryAction('Save').click();
    });
    expect(probes.at(-1)?.paths).toEqual(['/fixture/other.ts']);
    await act(async () => {
      probes.at(-1)!.finish(false);
    });
    expect(document.body.textContent).toContain('Synthetic extension failure');
    expect(closed).toEqual([]);
    expect(getPrimaryAction('Save').disabled).toBe(false);
    await act(async () => {
      getPrimaryAction('Save').click();
    });
    await act(async () => {
      probes.at(-1)!.finish(true);
    });
    expect(saved.at(-1)?.runtimeOverrides).toEqual({ piExtensions: ['/fixture/other.ts'] });
    expect(closed).toEqual([false]);
  });

  it('creates a Pi provider with selected extensions through the live-probe path', async () => {
    const saved: AgentConfigSubmitPayload[] = [];
    const scan = async () => ({
      success: true as const,
      discovery: {
        version: 1 as const,
        agentDir: '/fixture/pi',
        warnings: [],
        extensions: [{ path: '/fixture/plugin.ts', name: 'Plugin', source: 'directory' as const }],
      },
    });
    await renderDialog(
      { kind: 'create' },
      createMachine('Pi machine', {
        piExtensions: 1,
        providerSetup: PROVIDER_SETUP_PROTOCOL_VERSION,
      }),
      vi.fn(async (payload: AgentConfigSubmitPayload) => {
        saved.push(payload);
      }),
      undefined,
      async (args) => ({
        type: 'machine/acp-capabilities-refresh_response' as const,
        machineId: args.machineId,
        configId: args.configId,
        cliType: 'builtin',
        agentType: 'pi',
        success: true,
      }),
      scan
    );
    const button = (text: string) =>
      Array.from(document.querySelectorAll('button')).find((node) => node.textContent === text)!;
    await act(async () => {
      getOptionByText('Pi').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => {
      button('Scan extensions').click();
    });
    const field = document.querySelector('[aria-label="Pi extensions"]')!;
    await act(async () => {
      (field.querySelector('[role="checkbox"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      getPrimaryAction('Create').click();
    });
    await vi.waitFor(() => {
      expect(saved.at(-1)).toMatchObject({
        agentType: 'pi',
        runtimeOverrides: { piExtensions: ['/fixture/plugin.ts'] },
      });
    });
    expect(saved.at(-1)?.backgroundSetup).toBeUndefined();
  });

  it('ignores an old Pi scan after changing providers and saves a manual path on the new provider', async () => {
    const machine = createMachine('Pi machine', { piExtensions: 1 });
    const config: AgentConfigMeta = {
      id: 'old-pi' as AgentConfigId,
      machineId,
      name: 'Pi',
      cliType: 'builtin',
      agentType: 'pi',
      env: {},
    };
    let finish!: (
      result: Awaited<
        ReturnType<NonNullable<ComponentProps<typeof AgentConfigDialog>['onScanPiExtensions']>>
      >
    ) => void;
    const pending = new Promise<Parameters<typeof finish>[0]>((resolve) => {
      finish = resolve;
    });
    const saved: AgentConfigSubmitPayload[] = [];
    const submit = vi.fn(async (payload: AgentConfigSubmitPayload) => {
      saved.push(payload);
    });
    await renderDialog(
      { kind: 'edit', config },
      machine,
      submit,
      undefined,
      undefined,
      () => pending
    );
    const button = (text: string) =>
      Array.from(document.querySelectorAll('button')).find((node) => node.textContent === text)!;
    await act(async () => {
      button('Scan extensions').click();
    });
    await renderDialog(
      { kind: 'edit', config: { ...config, id: 'new-pi' as AgentConfigId } },
      machine,
      submit
    );
    await act(async () => {
      finish({
        success: true,
        discovery: {
          version: 1,
          agentDir: '/old/profile',
          warnings: [],
          extensions: [{ path: '/old/plugin.ts', name: 'Old plugin', source: 'directory' }],
        },
      });
    });
    expect(document.body.textContent).not.toContain('Old plugin');
    await act(async () => {
      setNativeInputValue(
        document.querySelector('input[aria-label="Extension path"]')!,
        ' /fixture/manual.ts '
      );
    });
    await act(async () => {
      button('Add path').click();
    });
    await act(async () => {
      getPrimaryAction('Save').click();
    });
    expect(saved.at(-1)).toMatchObject({
      id: 'new-pi',
      runtimeOverrides: { piExtensions: ['/fixture/manual.ts'] },
    });
  });

  it('does not reset the selected agent type when machine metadata refreshes while creating', async () => {
    const mode: AgentConfigDialogMode = { kind: 'create' };

    await renderDialog(mode, createMachine('Workstation'));
    expect(getSelectedOption()?.textContent).toContain('Codex');
    expect(
      getOptionButtons()
        .slice(0, 12)
        .map((option) => option.textContent)
    ).toEqual([
      expect.stringContaining('Codex'),
      expect.stringContaining('Claude'),
      expect.stringContaining('Antigravity'),
      expect.stringContaining('DeepSeek Harness'),
      expect.stringContaining('Grok'),
      expect.stringContaining('Pi'),
      expect.stringContaining('Kimi Code'),
      expect.stringContaining('Devin'),
      expect.stringContaining('Bub'),
      expect.stringContaining('Dimcode'),
      expect.stringContaining('Oh My Pi (OMP)'),
      expect.stringContaining('MiniMax Code'),
    ]);
    expect(getOptionButtons().some((option) => option.textContent?.includes('Lody Agent'))).toBe(
      false
    );
    expect(
      getOptionButtons().some((option) => option.textContent?.includes('DeepSeek over Claude Code'))
    ).toBe(false);
    expect(getOptionButtons()[12]?.textContent).toContain('Custom command');
    expect(
      listAddableProviders(i18next.t).some(
        (provider) =>
          provider.key === 'preset:deepseek-over-claude-code' ||
          provider.key === 'preset:deepseek-reasonix'
      )
    ).toBe(false);

    await act(async () => {
      getOptionByText('Custom command').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(getSelectedOption()?.textContent).toContain('Custom command');
    expect(document.body.querySelector('#custom-acp-command')).not.toBeNull();

    await renderDialog(mode, createMachine('Workstation refreshed'));

    expect(getSelectedOption()?.textContent).toContain('Custom command');
    expect(document.body.querySelector('#custom-acp-command')).not.toBeNull();
  });

  it('opens a new provider on the first addable provider the machine does not have yet', async () => {
    const machine = createMachine('Workstation');
    const codex = createBuiltinConfig({
      id: 'codex-config' as AgentConfigId,
      name: 'Codex',
      agentType: 'codex',
    });
    const claude = createBuiltinConfig({
      id: 'claude-config' as AgentConfigId,
      name: 'Claude',
      agentType: 'claude',
    });
    const antigravity = createBuiltinConfig({
      id: 'antigravity-config' as AgentConfigId,
      name: 'Antigravity',
      agentType: 'antigravity',
    });
    const mode: AgentConfigDialogMode = { kind: 'create' };
    const renderCreate = (configs: AgentConfigMeta[]) =>
      renderDialog(mode, machine, undefined, undefined, undefined, undefined, undefined, configs);

    await renderCreate([codex, claude]);
    expect(getSelectedOption()?.textContent).toContain('Antigravity');
    expect(document.querySelector<HTMLInputElement>('#agent-config-name')?.value).toBe(
      'Antigravity'
    );

    // A config list update while the dialog is open keeps the type it opened on.
    await renderCreate([codex, claude, antigravity]);
    expect(getSelectedOption()?.textContent).toContain('Antigravity');
    expect(document.querySelector<HTMLInputElement>('#agent-config-name')?.value).toBe(
      'Antigravity'
    );

    await renderDialog(
      { kind: 'create' },
      machine,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      [codex, claude, antigravity]
    );
    expect(getSelectedOption()?.textContent).toContain('Grok');
  });

  it('offers managed Antigravity without exposing its deprecated registry launcher', async () => {
    await renderDialog(
      { kind: 'create' },
      createMachine('Workstation', { providerSetup: PROVIDER_SETUP_PROTOCOL_VERSION })
    );
    const providers = listAddableProviders(i18next.t);
    expect(providers.some((p) => p.cliType === 'builtin' && p.agentType === 'antigravity')).toBe(
      true
    );
    expect(providers.some((p) => p.agentType === 'antigravity-acp')).toBe(false);
    const option = getOptionButtons().find((b) => b.textContent?.includes('Antigravity'));
    expect(option).toBeDefined();
    await act(async () => option?.click());
    expect(document.body.querySelector('#custom-acp-command')).toBeNull();
    expect(getSelectedOption()?.textContent).toContain('Antigravity');
  });

  it('saves the Antigravity skip-permissions launch choice only on capable machines', async () => {
    const saved: AgentConfigSubmitPayload[] = [];
    const mode: AgentConfigDialogMode = {
      kind: 'edit',
      config: createBuiltinConfig({
        id: 'agy-config' as AgentConfigId,
        name: 'Antigravity',
        agentType: 'antigravity',
      }),
    };
    const toggle = () =>
      document.querySelector<HTMLButtonElement>('#antigravity-skip-permissions')!;

    await renderDialog(mode, createMachine('Old daemon'));
    expect(toggle().disabled).toBe(true);
    expect(document.body.textContent).toContain('Update Lody on this machine');

    await renderDialog(
      mode,
      createMachine('Workstation', { antigravitySkipPermissions: 1 }),
      vi.fn(async (payload: AgentConfigSubmitPayload) => {
        saved.push(payload);
      })
    );
    expect(toggle().disabled).toBe(false);
    expect(toggle().getAttribute('aria-checked')).toBe('false');
    await act(async () => toggle().click());
    await act(async () => getPrimaryAction('Save').click());
    expect(saved.at(-1)?.runtimeOverrides).toEqual({ antigravitySkipPermissions: true });
    await act(async () => toggle().click());
    await act(async () => getPrimaryAction('Save').click());
    expect(saved.at(-1)?.runtimeOverrides).toBeUndefined();
  });

  it('saves a default permission for new conversations and never offers Plan', async () => {
    const saved: AgentConfigSubmitPayload[] = [];
    const machine = createMachine('Workstation');
    const capability = machine.acpCapabilities![getAcpCapabilityCacheKey(claudeConfigId)]!;
    machine.acpCapabilities![getAcpCapabilityCacheKey(claudeConfigId)] = {
      ...capability,
      provenance: 'runtime',
      modes: [
        { id: 'default', name: 'Ask before edits' },
        { id: 'bypassPermissions', name: 'Bypass permissions' },
        { id: 'plan', name: 'Plan mode' },
      ],
    };
    const config = createBuiltinConfig({
      id: claudeConfigId,
      name: 'Claude',
      agentType: 'claude',
      sessionDefaults: { modelId: 'opus', configOptionValues: {} },
    });
    await renderDialog(
      { kind: 'edit', config },
      machine,
      vi.fn(async (payload: AgentConfigSubmitPayload) => {
        saved.push(payload);
      })
    );

    expect(document.body.textContent).toContain('Default permission');
    const trigger = Array.from(document.body.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Last one I picked'
    );
    expect(trigger).toBeDefined();
    await act(async () => trigger!.click());
    const options = Array.from(document.body.querySelectorAll('[role="option"]'));
    expect(options.some((option) => option.textContent?.includes('Plan mode'))).toBe(false);
    await act(async () => {
      getTitleModelOptionByText('Bypass permissions').dispatchEvent(
        new MouseEvent('click', { bubbles: true })
      );
    });
    await act(async () => getPrimaryAction('Save').click());
    expect(saved.at(-1)?.sessionDefaults).toEqual({
      modelId: 'opus',
      modeId: 'bypassPermissions',
      configOptionValues: {},
    });
  });

  it('offers no presets to browse while keeping manual provider types', async () => {
    await renderDialog(
      { kind: 'create' },
      createMachine('Workstation', { providerSetup: PROVIDER_SETUP_PROTOCOL_VERSION })
    );
    expect(document.body.textContent).not.toContain('Presets');
    for (const name of ['GLM over', 'MiMo over', 'MiniMax over']) {
      expect(getOptionButtons().some((option) => option.textContent?.includes(name))).toBe(false);
    }
    expect(listAddableProviders(i18next.t).every((p) => p.cliType === 'builtin')).toBe(true);

    const search = document.body.querySelector<HTMLInputElement>('input[aria-label="Search"]');
    expect(search).not.toBeNull();
    await act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setValue?.call(search, 'glm');
      search?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(getOptionButtons().some((option) => option.textContent?.includes('GLM over'))).toBe(
      false
    );

    await act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setValue?.call(search, '');
      search?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => getOptionByText('Custom command').click());
    expect(document.body.querySelector('#custom-acp-command')).not.toBeNull();
  });

  it('leaves Lody Agent to its own settings page even while its beta is on', async () => {
    store.set(developerModeEnabledAtom, true);
    store.set(lodyAgentBetaEnabledAtom, true);
    await renderDialog(
      { kind: 'create' },
      createMachine('Workstation', { providerSetup: PROVIDER_SETUP_PROTOCOL_VERSION })
    );
    expect(getOptionButtons().some((option) => option.textContent?.includes('Lody Agent'))).toBe(
      false
    );
    expect(
      listAddableProviders(i18next.t).some((provider) => provider.agentType === 'sorbet')
    ).toBe(false);
  });

  it('pre-selects deep-linked builtin, preset, and custom targets while rejecting unknown registry ids', async () => {
    const codexForm = buildCreateFormFromLinkTarget(
      { kind: 'builtin', agentType: 'codex' },
      i18next.t
    );
    expect(codexForm).toMatchObject({ cliType: 'builtin', agentType: 'codex', name: 'Codex' });
    await renderDialog(
      { kind: 'create', initialForm: codexForm ?? undefined },
      createMachine('Workstation', { providerSetup: PROVIDER_SETUP_PROTOCOL_VERSION })
    );
    expect(getSelectedOption()?.textContent).toContain('Codex');

    const glmForm = buildCreateFormFromLinkTarget(
      { kind: 'preset', presetId: 'glm-over-claude-code' },
      i18next.t
    );
    await renderDialog(
      { kind: 'create', initialForm: glmForm ?? undefined },
      createMachine('Workstation', { providerSetup: PROVIDER_SETUP_PROTOCOL_VERSION })
    );
    expect(getSelectedOption()).toBeUndefined();
    expect(document.body.querySelector('#preset-token')).not.toBeNull();

    const customForm = buildCreateFormFromLinkTarget({ kind: 'custom' }, i18next.t);
    await renderDialog(
      { kind: 'create', initialForm: customForm ?? undefined },
      createMachine('Workstation', { providerSetup: PROVIDER_SETUP_PROTOCOL_VERSION })
    );
    expect(getSelectedOption()?.textContent).toContain('Custom command');
    expect(document.body.querySelector('#custom-acp-command')).not.toBeNull();

    expect(
      buildCreateFormFromLinkTarget(
        { kind: 'registry', agentType: 'nonexistent-registry-agent' },
        i18next.t
      )
    ).toBeNull();
  });

  it('queues Lody Agent creation and requires provider setup support', async () => {
    const onSubmit = vi.fn(async () => {});
    const mode: AgentConfigDialogMode = {
      kind: 'create',
      initialForm: { agentType: 'sorbet', cliType: 'builtin', name: 'Lody Agent' },
    };
    await renderDialog(mode, createMachine('Legacy workstation'), onSubmit);
    expect(getPrimaryAction('Create').disabled).toBe(true);

    await renderDialog(
      mode,
      createMachine('Workstation', { providerSetup: PROVIDER_SETUP_PROTOCOL_VERSION }),
      onSubmit
    );
    await act(async () => {
      getPrimaryAction('Create').click();
    });
    await vi.waitFor(() => {
      expect(onSubmit).toHaveBeenCalledWith(
        expect.objectContaining({ cliType: 'builtin', agentType: 'sorbet', backgroundSetup: true })
      );
    });
  });

  it('does not create Bub against a daemon without deferred provider setup', async () => {
    const onSubmit = vi.fn(async () => {});
    await renderDialog({ kind: 'create' }, createMachine('Legacy workstation'), onSubmit);

    await act(async () => {
      getOptionByText('Bub').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(getPrimaryAction('Create').disabled).toBe(true);
    expect(
      document.body.querySelector<HTMLButtonElement>('button[aria-label="Test agent capabilities"]')
        ?.disabled
    ).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it.each(['bub', 'dimcode', 'omp', 'sorbet'])('%s setup retry and refresh', async (agentType) => {
    const workspaceId = 'workspace-bub-test' as WorkspaceId;
    const workspaceSlug = 'workspace-bub-test';
    const agents = createAgentStore();
    store.set(runtimeAtom, {
      workspaceId,
      workspaceSlug,
      requestMachineAgentConfig: async (
        _machineId: MachineId,
        operation: AgentConfigControlOperation
      ) => agents.control(structuredClone(operation)),
      getMachineAcpBinaryProgress: () => null,
      subscribeMachineAcpBinaryProgress: () => () => {},
    } as unknown as WorkspaceRuntime);
    store.set(currentWorkspaceIdAtom, workspaceId);
    store.set(currentWorkspaceSlugAtom, workspaceSlug);
    const publishRow = (key: MachineFlockRow['key'], value: unknown) =>
      store.set(setMachineFlockRowsForMachineAtom, {
        workspaceId,
        machineId,
        rows: { [serializeMachineFlockKey(key)]: { key, value } as MachineFlockRow },
      });
    const onSubmit = async (payload: AgentConfigSubmitPayload) => {
      const { backgroundSetup, ...fields } = payload;
      const config = { ...fields, machineId };
      await store.set(
        backgroundSetup ? cmdCreateProviderSetupAtom : cmdCreateAgentConfigAtom,
        config
      );
    };
    const refresh: RefreshCapabilities = vi.fn(async (args) => ({
      type: 'machine/acp-capabilities-refresh_response',
      ...args,
      cliType: 'builtin',
      agentType,
      success: true,
    }));
    await renderDialog(
      { kind: 'create', initialForm: { agentType, cliType: 'builtin', name: agentType } },
      createMachine('Workstation', { providerSetup: PROVIDER_SETUP_PROTOCOL_VERSION }),
      onSubmit,
      vi.fn(async () => ({ status: 'installed' as const })),
      refresh
    );
    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>('button[aria-label="Test agent capabilities"]')!
        .click();
    });
    let setup = store.get(getAllProviderSetupsAtom)[0]!;
    expect(setup.config.agentType).toBe(agentType);
    expect(store.get(getAllAgentConfigAtom)).toEqual([]);
    expect(getPrimaryAction('Create').disabled).toBe(true);
    expect(getOptionByText('Claude').disabled).toBe(true);
    expect(refresh).not.toHaveBeenCalled();

    const cancelledId = setup.id;
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('button[aria-label="Delete"]')!.click();
    });
    expect(store.get(getAllProviderSetupsAtom)).toEqual([]);
    expect([...agents.flock.scan({ prefix: ['providerSetup'] })]).toEqual([]);
    expect(getOptionByText('Claude').disabled).toBe(false);
    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>('button[aria-label="Test agent capabilities"]')!
        .click();
    });
    setup = store.get(getAllProviderSetupsAtom)[0]!;
    expect(setup.id).not.toBe(cancelledId);

    await act(async () => {
      publishRow(machineFlockKeys.providerSetup(setup.id), {
        ...setup,
        status: 'failed',
        failureCode: agentType === 'sorbet' ? 'verification-failed' : 'runtime-unavailable',
      });
    });
    if (agentType === 'bub') {
      expect(document.body.textContent).toContain('Bub or its ACP server is not installed');
      expect(document.body.textContent).toContain(
        'curl -fsSL https://bub.build/install.sh | bash -- --preset acp'
      );
      expect(document.body.textContent).toContain('Open install guide');
    } else if (agentType === 'omp') {
      expect(document.body.textContent).toContain('Install Oh My Pi on the target machine');
      expect(document.body.textContent).toContain('Open install guide');
      expect(document.body.textContent).not.toContain('npm install');
    } else if (agentType === 'dimcode') {
      expect(document.body.textContent).toContain('npm install -g dimcode');
      expect(document.body.textContent).not.toContain('Open install guide');
    } else {
      expect(document.body.textContent).not.toContain('npm install -g dimcode');
    }
    await act(async () => {
      getPrimaryAction('Retry').click();
    });
    expect(store.get(getAllProviderSetupsAtom)[0]).toMatchObject({
      status: 'queued',
      attempt: 2,
    });
    expect(document.body.textContent).not.toContain('Install it in one step:');

    await act(async () => {
      finishSetup(agents, setup);
      publishRow(machineFlockKeys.agentConfig(setup.id), setup.config);
    });
    expect(getPrimaryAction('Save').disabled).toBe(false);
    expect(document.body.querySelector('#agent-config-name')?.closest('[hidden]')).toBeNull();
    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>('button[aria-label="Refresh agent capabilities"]')!
        .click();
    });
    expect(document.body.textContent).toContain('Ready');
    expect(store.get(getAllProviderSetupsAtom)).toEqual([]);
    expect(store.get(getAllAgentConfigAtom).map((config) => config.id)).toEqual([setup.id]);
    expect(refresh).toHaveBeenCalledWith(
      expect.objectContaining({ machineId, configId: setup.id })
    );
  });

  const getTabByName = (name: string): HTMLButtonElement => {
    const tab = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
      (button) => button.textContent?.trim() === name
    );
    if (!tab) {
      throw new Error(`Expected tab "${name}"`);
    }
    return tab;
  };

  const selectTab = async (name: string): Promise<void> => {
    // A whole press, not just its first half: the strip is Base UI's now and a
    // tab is taken on the click, while Radix took it on the mousedown.
    await act(async () => {
      const tab = getTabByName(name);
      const press = { bubbles: true, cancelable: true, button: 0 };
      tab.dispatchEvent(new MouseEvent('mousedown', press));
      tab.focus();
      tab.dispatchEvent(new MouseEvent('mouseup', press));
      tab.click();
    });
  };

  const getVisibleDeepSeekEndpointInput = (): HTMLInputElement | null => {
    const input = document.body.querySelector<HTMLInputElement>('#deepseek-endpoint');
    if (!input) return null;
    const panel = input.closest<HTMLElement>('[role="tabpanel"]');
    if (panel?.hidden) return null;
    return input;
  };

  function getPrimaryAction(label: 'Create' | 'Save' | 'Retry'): HTMLButtonElement {
    const button = Array.from(document.body.querySelectorAll('button')).find(
      (candidate) => candidate.textContent?.trim() === label
    );
    if (!button) {
      throw new Error(`Expected ${label} button`);
    }
    return button;
  }

  const openAdditionalEnvSection = async (): Promise<HTMLTextAreaElement> => {
    const environmentSection = Array.from(document.body.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Additional environment variables')
    );
    await act(async () => {
      environmentSection?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const envTextArea = Array.from(
      document.body.querySelectorAll<HTMLTextAreaElement>('textarea')
    ).at(-1);
    if (!envTextArea) {
      throw new Error('Expected additional environment textarea');
    }
    return envTextArea;
  };

  const renderDeepSeekCreate = (
    onSubmit = vi.fn(async (_payload: AgentConfigSubmitPayload) => {}),
    onCheckBinaryStatus = vi.fn(async () => ({ status: 'not-installed' as const }))
  ) =>
    renderDialog(
      {
        kind: 'create',
        initialForm: {
          name: 'DeepSeek Harness',
          cliType: 'builtin',
          agentType: 'deepseek',
        },
      },
      createMachine('Workstation'),
      onSubmit,
      onCheckBinaryStatus
    );

  const renderDeepSeekEdit = (
    env: Record<string, string>,
    onSubmit = vi.fn(async (_payload: AgentConfigSubmitPayload) => {})
  ) =>
    renderDialog(
      {
        kind: 'edit',
        config: {
          id: claudeConfigId,
          machineId,
          name: 'DeepSeek Harness',
          description: undefined,
          cliType: 'builtin',
          agentType: 'deepseek',
          env,
        } as AgentConfigMeta,
      },
      createMachine('Workstation'),
      onSubmit
    );

  it('defaults DeepSeek Harness to the official endpoint and keeps it out of managed runtime setup', async () => {
    const onCheckBinaryStatus = vi.fn(async () => ({ status: 'not-installed' as const }));
    const onSubmit = vi.fn(async (_payload: AgentConfigSubmitPayload) => {});
    await renderDeepSeekCreate(onSubmit, onCheckBinaryStatus);
    const displayedConfigId = document
      .querySelector('[data-testid="agent-config-dialog"]')
      ?.getAttribute('data-agent-config-id');
    expect(displayedConfigId).toMatch(/^[0-9a-f-]{36}$/u);

    expect(onCheckBinaryStatus).not.toHaveBeenCalled();
    expect(getTabByName('DeepSeek official').getAttribute('aria-selected')).toBe('true');
    expect(getTabByName('Custom endpoint').getAttribute('aria-selected')).toBe('false');
    expect(getVisibleDeepSeekEndpointInput()).toBeNull();
    expect(document.body.querySelector('label[for="deepseek-api-key"]')?.textContent).toBe(
      'DeepSeek API Key'
    );
    const apiKeyInput = document.body.querySelector<HTMLInputElement>('#deepseek-api-key');
    expect(apiKeyInput?.type).toBe('password');
    const createButton = getPrimaryAction('Create');
    expect(createButton.disabled).toBe(true);

    await act(async () => {
      setNativeInputValue(apiKeyInput!, 'sk-deepseek-test');
    });
    expect(createButton.disabled).toBe(false);

    const envTextArea = await openAdditionalEnvSection();
    expect(document.body.textContent).toContain(
      'DEEPSEEK_API_KEY and DEEPSEEK_BASE_URL are set above and cannot be overridden here.'
    );
    expect(envTextArea.value).not.toContain('DEEPSEEK_API_KEY');
    expect(envTextArea.value).not.toContain('DEEPSEEK_BASE_URL');

    await act(async () => {
      createButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    await vi.waitFor(() => {
      expect(onSubmit).toHaveBeenCalledWith(
        expect.objectContaining({
          id: displayedConfigId,
          cliType: 'builtin',
          agentType: 'deepseek',
          env: {
            DEEPSEEK_API_KEY: 'sk-deepseek-test',
            DEEPSEEK_BASE_URL: 'https://api.deepseek.com/anthropic',
          },
        })
      );
    });
  });

  it('shows the owning machine DSH YAML path per Provider and hides it for old daemons', async () => {
    const workspaceId = 'dsh-path-workspace' as WorkspaceId;
    const pathKey = machineFlockKeys.dotlodyPath();
    const rows = [{ key: pathKey, value: '/remote/lody-data' }];
    store.set(runtimeAtom, {
      workspaceId,
      workspaceSlug: 'dsh-path-workspace',
      repo: { openFlockDoc: async () => ({ flock: { scan: () => rows.values() } }) },
      getMachineAcpBinaryProgress: () => null,
      subscribeMachineAcpBinaryProgress: () => () => {},
    } as unknown as WorkspaceRuntime);
    store.set(currentWorkspaceIdAtom, workspaceId);
    store.set(currentWorkspaceSlugAtom, 'dsh-path-workspace');
    store.set(setMachineFlockRowsForMachineAtom, {
      workspaceId,
      machineId,
      rows: { [serializeMachineFlockKey(pathKey)]: rows[0]! },
    });
    const mode = (id: string): AgentConfigDialogMode => ({
      kind: 'edit',
      config: {
        id: id as AgentConfigId,
        machineId,
        name: 'Same DSH name',
        cliType: 'builtin',
        agentType: 'deepseek',
        env: {},
      },
    });
    const machine = createMachine('Remote machine', { dshProviderIsolation: 1 });
    await renderDialog(mode('provider-a'), machine);
    expect(document.body.textContent).toContain(
      'Configuration path: /remote/lody-data/dsh/providers/provider-a/profiles/lody-acp/cordis.patch.yml'
    );
    await renderDialog(mode('provider-b'), machine);
    expect(document.body.textContent).toContain(
      '/remote/lody-data/dsh/providers/provider-b/profiles/lody-acp/cordis.patch.yml'
    );
    expect(document.body.textContent).not.toContain('/providers/provider-a/');
    await renderDialog(mode('provider-b'), createMachine('Old daemon'));
    expect(document.body.textContent).not.toContain('Configuration path:');
  });

  it('requires a valid custom DeepSeek endpoint and saves the trimmed URL as-is', async () => {
    const onSubmit = vi.fn(async (_payload: AgentConfigSubmitPayload) => {});
    await renderDeepSeekCreate(onSubmit);

    await selectTab('Custom endpoint');
    expect(getTabByName('Custom endpoint').getAttribute('aria-selected')).toBe('true');
    expect(document.body.querySelector('label[for="deepseek-api-key"]')?.textContent).toBe(
      'API Key'
    );

    const apiKeyInput = document.body.querySelector<HTMLInputElement>('#deepseek-api-key');
    await act(async () => {
      setNativeInputValue(apiKeyInput!, 'sk-deepseek-test');
    });
    const createButton = getPrimaryAction('Create');
    expect(createButton.disabled).toBe(true);

    const endpointInput = getVisibleDeepSeekEndpointInput();
    expect(endpointInput).not.toBeNull();
    expect(document.body.querySelector('#deepseek-models')).toBeNull();
    expect(document.body.textContent).toContain(
      'Available models are discovered automatically from the endpoint when this provider is verified.'
    );
    await act(async () => {
      setNativeInputValue(endpointInput!, 'not-a-url');
    });
    expect(createButton.disabled).toBe(true);

    await act(async () => {
      setNativeInputValue(endpointInput!, 'ftp://llm.example.com');
    });
    expect(createButton.disabled).toBe(true);

    await act(async () => {
      setNativeInputValue(endpointInput!, '  https://llm.example.com/open/v1  ');
    });
    expect(createButton.disabled).toBe(false);

    await act(async () => {
      createButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    await vi.waitFor(() => {
      expect(onSubmit).toHaveBeenCalledWith(
        expect.objectContaining({
          cliType: 'builtin',
          agentType: 'deepseek',
          env: {
            DEEPSEEK_API_KEY: 'sk-deepseek-test',
            DEEPSEEK_BASE_URL: 'https://llm.example.com/open/v1',
          },
        })
      );
    });
  });

  it.each([
    { label: 'no base URL', env: { DEEPSEEK_API_KEY: 'sk-old' } },
    {
      label: 'the official URL',
      env: { DEEPSEEK_API_KEY: 'sk-old', DEEPSEEK_BASE_URL: 'https://api.deepseek.com' },
    },
    {
      label: 'a trailing slash',
      env: { DEEPSEEK_API_KEY: 'sk-old', DEEPSEEK_BASE_URL: 'https://api.deepseek.com/' },
    },
    {
      label: 'a /v1 path',
      env: { DEEPSEEK_API_KEY: 'sk-old', DEEPSEEK_BASE_URL: 'https://api.deepseek.com/v1' },
    },
    {
      label: 'a /v1 trailing slash',
      env: { DEEPSEEK_API_KEY: 'sk-old', DEEPSEEK_BASE_URL: 'https://api.deepseek.com/v1/' },
    },
    {
      label: 'a Messages root',
      env: { DEEPSEEK_API_KEY: 'sk-old', DEEPSEEK_BASE_URL: 'https://api.deepseek.com/anthropic' },
    },
    {
      label: 'a versioned Messages root',
      env: {
        DEEPSEEK_API_KEY: 'sk-old',
        DEEPSEEK_BASE_URL: 'https://api.deepseek.com/anthropic/v1/',
      },
    },
  ])('opens and saves the official DeepSeek endpoint with $label', async ({ env }) => {
    const onSubmit = vi.fn(async (_payload: AgentConfigSubmitPayload) => {});
    await renderDeepSeekEdit(env, onSubmit);

    expect(getTabByName('DeepSeek official').getAttribute('aria-selected')).toBe('true');
    expect(getVisibleDeepSeekEndpointInput()).toBeNull();
    expect(document.body.querySelector<HTMLInputElement>('#deepseek-api-key')?.value).toBe(
      'sk-old'
    );
    await act(async () => {
      getPrimaryAction('Save').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        env: {
          DEEPSEEK_API_KEY: 'sk-old',
          DEEPSEEK_BASE_URL: 'https://api.deepseek.com/anthropic',
        },
      })
    );
  });

  it('keeps DeepSeek key and custom endpoint drafts when switching tabs, and official save drops the custom URL', async () => {
    const onSubmit = vi.fn(async (_payload: AgentConfigSubmitPayload) => {});
    await renderDeepSeekEdit(
      {
        DEEPSEEK_API_KEY: 'sk-old',
        DEEPSEEK_BASE_URL: 'https://llm.example.com/open',
      },
      onSubmit
    );

    await act(async () => {
      setNativeInputValue(
        document.body.querySelector<HTMLInputElement>('#deepseek-api-key')!,
        'sk-updated'
      );
    });
    await act(async () => {
      setNativeInputValue(getVisibleDeepSeekEndpointInput()!, 'https://llm.example.com/open/v1');
    });

    await selectTab('DeepSeek official');
    expect(getVisibleDeepSeekEndpointInput()).toBeNull();
    expect(document.body.querySelector<HTMLInputElement>('#deepseek-api-key')?.value).toBe(
      'sk-updated'
    );

    await selectTab('Custom endpoint');
    expect(getVisibleDeepSeekEndpointInput()?.value).toBe('https://llm.example.com/open/v1');

    await selectTab('DeepSeek official');
    await act(async () => {
      getPrimaryAction('Save').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        env: {
          DEEPSEEK_API_KEY: 'sk-updated',
          DEEPSEEK_BASE_URL: 'https://api.deepseek.com/anthropic',
        },
      })
    );
  });

  it('ignores protected DeepSeek env keys typed in the additional environment textarea', async () => {
    const onSubmit = vi.fn(async (_payload: AgentConfigSubmitPayload) => {});
    await renderDeepSeekCreate(onSubmit);

    await act(async () => {
      setNativeInputValue(
        document.body.querySelector<HTMLInputElement>('#deepseek-api-key')!,
        'sk-deepseek-test'
      );
    });

    const envTextArea = await openAdditionalEnvSection();
    await act(async () => {
      setNativeTextAreaValue(
        envTextArea,
        [
          'DEEPSEEK_API_KEY=sk-from-textarea',
          'DEEPSEEK_BASE_URL=https://evil.example.com',
          'ACP_EXTENSION_DSH_MODELS=["evil-model"]',
          'EXTRA_FLAG=1',
        ].join('\n')
      );
    });
    expect(envTextArea.value).toContain('EXTRA_FLAG=1');
    expect(envTextArea.value).not.toContain('DEEPSEEK_API_KEY');
    expect(envTextArea.value).not.toContain('DEEPSEEK_BASE_URL');
    expect(envTextArea.value).not.toContain('ACP_EXTENSION_DSH_MODELS');

    await act(async () => {
      getPrimaryAction('Create').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        env: {
          EXTRA_FLAG: '1',
          DEEPSEEK_API_KEY: 'sk-deepseek-test',
          DEEPSEEK_BASE_URL: 'https://api.deepseek.com/anthropic',
        },
      })
    );
  });

  it('shows the managed Kimi Node requirement before create', async () => {
    const onSubmit = vi.fn(async () => {});
    await renderDialog(
      {
        kind: 'create',
        initialForm: { name: 'Kimi Code', cliType: 'builtin', agentType: 'kimi' },
      },
      createMachine('Old Node workstation'),
      onSubmit,
      vi.fn(async () => ({
        status: 'incompatible-host' as const,
        current: '22.18.0',
        required: '22.19.0',
      }))
    );

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain(
        'Kimi Code requires Node ≥22.19.0; this machine is using 22.18.0.'
      );
    });
    const createButton = Array.from(document.body.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Create'
    );
    expect(createButton?.disabled).toBe(true);
    await act(async () => {
      createButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  const runtimeButton = (text: string) =>
    Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === text
    );
  const showRuntime = (
    check: NonNullable<ComponentProps<typeof AgentConfigDialog>['onCheckBinaryStatus']>,
    install: NonNullable<ComponentProps<typeof AgentConfigDialog>['onInstallBinary']>
  ) =>
    renderDialog(
      { kind: 'edit', config: createBuiltinConfig() },
      createMachine('Test', { managedRuntimeUpdates: 1 }),
      undefined,
      { onCheckBinaryStatus: check, onInstallBinary: install }
    );

  it('keeps the installed version while updating and retries a failed update from the same dialog', async () => {
    const transfer = Promise.withResolvers<void>();
    let phase: 'available' | 'failed' | 'done' = 'available';
    await showRuntime(
      async ({ includeRuntimeUpdate }) => ({
        status: 'installed',
        version: phase === 'done' ? '1.1' : '1.0',
        runtimeUpdate:
          includeRuntimeUpdate && phase !== 'done' ? { targetVersion: '1.1', phase } : undefined,
      }),
      async (args) => {
        if (args.machineId !== machineId || args.agentType !== 'kimi')
          throw new Error('wrong runtime');
        if (phase === 'available') {
          await transfer.promise;
          phase = 'failed';
          throw new Error('offline');
        }
        phase = 'done';
      }
    );
    expect(document.body.textContent).toContain('Kimi Code 1.0 is installed');
    await act(async () => runtimeButton('Update to 1.1')?.click());
    expect(document.body.textContent).toContain('Kimi Code 1.1');
    expect(document.body.textContent).toContain('Downloading…');
    expect(runtimeButton('Update to 1.1')).toBeUndefined();
    await act(async () => transfer.resolve());
    expect(document.body.textContent).toContain('Kimi Code 1.0 is installed');
    expect(document.body.textContent).toContain('download failed');
    await act(async () => runtimeButton('Retry download')?.click());
    expect(document.body.textContent).toContain('Kimi Code 1.1 is installed');
    expect(document.body.textContent).not.toContain('Kimi Code 1.0');
    expect(runtimeButton('Retry download')).toBeUndefined();
  });

  it('follows background progress while visible and reads the published version on return', async () => {
    vi.useFakeTimers();
    try {
      const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
      let percent = 41;
      let published = false;
      await showRuntime(
        async () =>
          published
            ? { status: 'installed', version: '2.0' }
            : {
                status: 'installed',
                version: '1.9',
                runtimeUpdate: { targetVersion: '2.0', phase: 'downloading', percent },
              },
        async () => {
          throw new Error('unexpected install');
        }
      );
      expect(document.body.textContent).toContain('Kimi Code 1.9 is installed');
      expect(document.body.textContent).toContain('Kimi Code 2.0');
      expect(document.body.textContent).toContain('Downloading… 41%');
      expect(runtimeButton('Update to 2.0')).toBeUndefined();
      percent = 62;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1500);
      });
      expect(document.body.textContent).toContain('Downloading… 62%');
      hidden.mockReturnValue(true);
      document.dispatchEvent(new Event('visibilitychange'));
      published = true;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1500);
      });
      expect(document.body.textContent).toContain('Downloading… 62%');
      hidden.mockReturnValue(false);
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(document.body.textContent).toContain('Kimi Code 2.0 is installed');
      expect(document.body.textContent).not.toContain('Downloading…');
    } finally {
      vi.useRealTimers();
    }
  });

  it('rechecks a failed status read before offering a first download and hides it for a custom path', async () => {
    let unavailable = true;
    await showRuntime(
      async () => {
        if (unavailable) throw new Error('status unavailable');
        return {
          status: 'not-installed',
          version: '3.0',
          runtimeUpdate: { targetVersion: '3.0', phase: 'available' },
        };
      },
      async () => {}
    );
    expect(document.body.textContent).toContain('Could not check the agent download');
    expect(runtimeButton('Retry download')).toBeUndefined();
    unavailable = false;
    await act(async () => runtimeButton('Retry')?.click());
    expect(runtimeButton('Download 3.0')).toBeDefined();
    expect(document.body.textContent).not.toContain('3.0 is installed');
    const input = document.querySelector<HTMLInputElement>('#builtin-runtime-path');
    if (!input) throw new Error('Expected a runtime path');
    await act(async () => setNativeInputValue(input, '/fixture/kimi'));
    expect(runtimeButton('Download 3.0')).toBeUndefined();
  });

  it('continues showing verification after the update request times out', async () => {
    let verifying = false;
    await showRuntime(
      async () => ({
        status: 'installed',
        version: '1.0',
        runtimeUpdate: { targetVersion: '1.1', phase: verifying ? 'verifying' : 'available' },
      }),
      async () => {
        verifying = true;
        throw new Error('RPC timed out');
      }
    );
    await act(async () => runtimeButton('Update to 1.1')?.click());
    expect(document.body.textContent).toContain('Kimi Code 1.0 is installed');
    expect(document.body.textContent).toContain('Verifying download…');
    expect(runtimeButton('Retry download')).toBeUndefined();
  });

  it('ignores late install failures after switching to a provider on a legacy machine', async () => {
    const transfer = Promise.withResolvers<void>();
    await showRuntime(
      async () => ({
        status: 'not-installed',
        version: '1.1',
        runtimeUpdate: { targetVersion: '1.1', phase: 'available' },
      }),
      () => transfer.promise
    );
    await act(async () => runtimeButton('Download 1.1')?.click());
    expect(document.body.textContent).toContain('Downloading…');
    await renderDialog(
      {
        kind: 'edit',
        config: createBuiltinConfig({ id: claudeConfigId, name: 'Claude', agentType: 'claude' }),
      },
      createMachine('Legacy'),
      undefined,
      async (args) => {
        if ('includeRuntimeUpdate' in args) throw new Error('unsupported request');
        return { status: 'installed', version: '4.0' };
      }
    );
    await act(async () => transfer.reject(new Error('offline')));
    expect(document.body.textContent).toContain('Claude Code 4.0 is installed');
    expect(document.body.textContent).not.toContain('download failed');
    expect(document.body.textContent).not.toContain('Downloading…');
  });

  it('shows the sign-in button automatically after downloading Antigravity during creation', async () => {
    const transfer = Promise.withResolvers<void>();
    let installed = false;
    const onSubmit = vi.fn(async (_payload: AgentConfigSubmitPayload) => undefined);
    const onRefreshCapabilities = vi.fn<RefreshCapabilities>();
    const machine = createMachine('Fresh workstation', {
      managedRuntimeUpdates: 1,
      providerSetup: PROVIDER_SETUP_PROTOCOL_VERSION,
      acpAuthenticationInteractions: 2,
    });
    store.set(machineMetaCacheAtom, { [getMachineRoomId(machine.id)]: machine });
    await renderDialog(
      {
        kind: 'create',
        initialForm: { name: 'Antigravity', cliType: 'builtin', agentType: 'antigravity' },
      },
      machine,
      onSubmit,
      {
        onCheckBinaryStatus: async () =>
          installed
            ? { status: 'installed', version: '1.5.29' }
            : {
                status: 'not-installed',
                version: '1.5.29',
                runtimeUpdate: { targetVersion: '1.5.29', phase: 'available' },
              },
        onInstallBinary: async (args) => {
          if (args.machineId !== machineId || args.agentType !== 'antigravity') {
            throw new Error('wrong runtime');
          }
          await transfer.promise;
          installed = true;
        },
      },
      onRefreshCapabilities
    );

    expect(runtimeButton('Download 1.5.29')).toBeDefined();
    expect(runtimeButton('Sign in with Google')).toBeUndefined();

    await act(async () => runtimeButton('Download 1.5.29')?.click());
    expect(document.body.textContent).toContain('Downloading…');
    expect(runtimeButton('Sign in with Google')).toBeUndefined();

    await act(async () => transfer.resolve());
    expect(document.body.textContent).toContain('Antigravity 1.5.29 is installed');
    const signInButton = runtimeButton('Sign in with Google');
    expect(signInButton).toBeDefined();
    expect(signInButton?.disabled).toBe(false);
    expect(runtimeButton('Sign in again')).toBeUndefined();
    expect(document.body.textContent).not.toContain(
      'Sign in again if this provider stopped accepting your account.'
    );
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onRefreshCapabilities).not.toHaveBeenCalled();

    const input = document.querySelector<HTMLInputElement>('#builtin-runtime-path');
    if (!input) throw new Error('Expected a runtime path');
    await act(async () => setNativeInputValue(input, '/fixture/agy'));
    expect(runtimeButton('Sign in with Google')).toBeUndefined();
    await act(async () => setNativeInputValue(input, ''));
    expect(runtimeButton('Sign in with Google')).toBeDefined();
  });

  it('keeps builtin sign-in hidden on create for env-authenticated Claude and Pi even when installed', async () => {
    await renderDialog(
      {
        kind: 'create',
        initialForm: {
          name: 'Claude API',
          cliType: 'builtin',
          agentType: 'claude',
          env: { ANTHROPIC_API_KEY: 'sk-ant-fixture' },
        },
      },
      createMachine('Ready workstation', {
        managedRuntimeUpdates: 1,
        acpAuthenticationInteractions: 2,
      }),
      undefined,
      vi.fn(async () => ({ status: 'installed' as const, version: '2.1.0' }))
    );
    expect(runtimeButton('Sign in with Claude')).toBeUndefined();

    await renderDialog(
      {
        kind: 'create',
        initialForm: { name: 'Pi', cliType: 'builtin', agentType: 'pi' },
      },
      createMachine('Ready workstation', {
        managedRuntimeUpdates: 1,
        acpAuthenticationInteractions: 2,
      }),
      undefined,
      vi.fn(async () => ({ status: 'installed' as const, version: '1.0.0' }))
    );
    expect(
      Array.from(document.body.querySelectorAll('button')).find((button) =>
        button.textContent?.includes('Sign in')
      )
    ).toBeUndefined();
  });

  it('persists a managed builtin setup without waiting for its runtime download', async () => {
    const onSubmit = vi.fn(async (_payload: AgentConfigSubmitPayload) => {});
    const onRefreshCapabilities = vi.fn<RefreshCapabilities>();
    await renderDialog(
      {
        kind: 'create',
        initialForm: { name: 'Codex', cliType: 'builtin', agentType: 'codex' },
      },
      createMachine('Fresh workstation', { providerSetup: PROVIDER_SETUP_PROTOCOL_VERSION }),
      onSubmit,
      vi.fn(async () => ({ status: 'not-installed' as const })),
      onRefreshCapabilities
    );

    expect(document.body.textContent).toContain(
      'Lody will download and verify it in the background after you add this provider.'
    );
    const createButton = Array.from(document.body.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Create'
    );
    if (!createButton) throw new Error('Expected the Create button');
    await act(async () => {
      createButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(onSubmit).toHaveBeenCalledOnce();
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({
      cliType: 'builtin',
      agentType: 'codex',
      backgroundSetup: true,
    });
    expect(onRefreshCapabilities).not.toHaveBeenCalled();
  });

  it('revalidates a built-in provider when its environment changes after a successful test', async () => {
    const onSubmit = vi.fn(async () => {});
    const onRefreshCapabilities = vi.fn<RefreshCapabilities>(async (args) => ({
      type: 'machine/acp-capabilities-refresh_response',
      machineId: args.machineId,
      configId: args.configId,
      cliType: 'builtin',
      agentType: 'codex',
      success: true,
    }));
    await renderDialog(
      {
        kind: 'create',
        initialForm: { name: 'Codex', cliType: 'builtin', agentType: 'codex' },
      },
      createMachine('Ready workstation'),
      onSubmit,
      vi.fn(async () => ({ status: 'installed' as const })),
      onRefreshCapabilities
    );

    const testButton = Array.from(document.body.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Test'
    );
    await act(async () => {
      testButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await vi.waitFor(() => expect(onRefreshCapabilities).toHaveBeenCalledOnce());

    const environmentButton = Array.from(document.body.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Environment variables')
    );
    await act(async () => {
      environmentButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const envTextArea = Array.from(
      document.body.querySelectorAll<HTMLTextAreaElement>('textarea')
    ).at(-1);
    expect(envTextArea).toBeDefined();
    await act(async () => {
      setNativeTextAreaValue(envTextArea!, 'OPENAI_API_KEY=changed');
    });

    const createButton = Array.from(document.body.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Create'
    );
    await act(async () => {
      createButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2));
    expect(onRefreshCapabilities).toHaveBeenCalledTimes(2);
  });

  const findSignInAgainButton = (): HTMLButtonElement | undefined =>
    Array.from(document.body.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Sign in again'
    );

  const renderEditingBuiltin = (overrides: Partial<AgentConfigMeta>) =>
    renderDialog(
      {
        kind: 'edit',
        config: {
          id: claudeConfigId,
          machineId,
          name: 'Provider',
          description: undefined,
          cliType: 'builtin',
          agentType: 'claude',
          env: {},
          ...overrides,
        } as AgentConfigMeta,
      },
      createMachine('Workstation')
    );

  it.each([
    {
      label: 'a DeepSeek preset',
      overrides: {
        brandId: 'deepseek' as const,
        env: {
          ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
          ANTHROPIC_AUTH_TOKEN: 'sk-test',
        },
      },
    },
  ])('hides signing in again while editing $label', async ({ overrides }) => {
    await renderEditingBuiltin(overrides);

    expect(findSignInAgainButton()).toBeUndefined();
  });

  // Claude and Grok generate their own title over ACP, so the setting is
  // obsolete for them. Kimi keeps it (covered by the normalization test below).
  it.each(['claude', 'grok'])(
    'hides the title generation section for builtin %s',
    async (agentType) => {
      await renderDialog(
        { kind: 'edit', config: createBuiltinConfig({ name: 'ACP-owned', agentType }) },
        createTitleConfigMachine()
      );

      expect(document.body.textContent).not.toContain('Title generation');
    }
  );

  it.each([undefined, { model: 'gpt-5.6-sol', reasoning_effort: 'high', mode: 'read-only' }])(
    'shows and saves Codex title configuration even with an old ownership cache: %j',
    async (configured) => {
      const config = createBuiltinConfig({
        agentType: 'codex',
        titleGeneration: configured ? { configOptionValues: configured } : undefined,
      });
      const machine = createMachine('Workstation');
      machine.acpCapabilities = {
        [getAcpCapabilityCacheKey(config.id)]: {
          ...createTitleConfigMachine().acpCapabilities![getAcpCapabilityCacheKey(kimiConfigId)]!,
          agentType: 'codex',
          sessionTitle: true,
          ...getStaticBuiltinAcpCapabilities('builtin', 'codex'),
        },
      };
      const onSubmit = vi.fn(async () => {});
      await renderDialog({ kind: 'edit', config }, machine, onSubmit);
      expect(document.body.textContent).toContain('Title generation');
      await act(async () => {
        Array.from(document.body.querySelectorAll('button'))
          .find((button) => button.textContent?.trim() === 'Save')!
          .click();
      });
      expect(onSubmit).toHaveBeenCalledWith(
        expect.objectContaining({
          titleGeneration: {
            configOptionValues: expect.objectContaining(
              configured ?? {
                model: 'gpt-5.6-luna',
                reasoning_effort: 'low',
                mode: 'agent-full-access',
              }
            ),
          },
        })
      );
    }
  );

  it.each([true, false])(
    'uses advertised title ownership in settings: %s',
    async (sessionTitle) => {
      const machine = createTitleConfigMachine();
      const entry = machine.acpCapabilities?.[getAcpCapabilityCacheKey(kimiConfigId)];
      if (!entry) throw new Error('Missing capability fixture');
      entry.sessionTitle = sessionTitle;
      await renderDialog({ kind: 'edit', config: createBuiltinConfig() }, machine);
      expect(document.body.textContent?.includes('Title generation')).toBe(!sessionTitle);
    }
  );

  it.each([true, false])(
    'only hides custom title settings for the matching command: %s',
    async (matches) => {
      const customAcp = { command: 'title-agent', args: ['--acp'] };
      const machine = createTitleConfigMachine();
      const entry = machine.acpCapabilities?.[getAcpCapabilityCacheKey(kimiConfigId)];
      if (!entry) throw new Error('Missing capability fixture');
      Object.assign(entry, {
        cliType: 'custom',
        agentType: 'custom-title',
        sessionTitle: true,
        sourceVersion: `custom:${serializeCustomAcpLaunchSpec(matches ? customAcp : { command: 'other-agent' })}`,
      });
      await renderDialog(
        {
          kind: 'edit',
          config: createBuiltinConfig({
            cliType: 'custom',
            agentType: 'custom-title',
            customAcp,
          }),
        },
        machine
      );
      expect(document.body.textContent?.includes('Title generation')).toBe(!matches);
    }
  );

  it('distinguishes a busy machine from a built-in-only probe and allows a fresh test after switching CLI', async () => {
    const failures = [
      'request_failed: Provider checks are busy. Try again shortly.',
      'request_failed: Could not run the built-in provider. Check the saved configuration, runtime and sign-in method.',
    ];
    await renderDialog(
      {
        kind: 'create',
        initialForm: {
          name: 'Synthetic agent',
          cliType: 'custom',
          agentType: 'custom-fixture',
          customCommandLine: 'fixture-agent --acp',
        },
      },
      createMachine('Workstation'),
      undefined,
      undefined,
      async ({ machineId, configId }) => {
        const failure = failures.shift();
        if (failure) throw new Error(failure);
        return {
          type: 'machine/acp-capabilities-refresh_response',
          machineId,
          configId,
          cliType: 'custom',
          agentType: 'custom-fixture',
          success: true,
        };
      }
    );
    const action = (label: string) =>
      document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
    await act(async () => action('Test command')!.click());
    expect(document.body.textContent).toContain('Provider checks are busy');
    await act(async () => action('Retry capability probe')!.click());
    expect(document.body.textContent).toContain('TypeScript CLI');
    expect(document.body.textContent).not.toContain('request_failed');
    expect(document.body.textContent).not.toContain('Click Test to refresh available options.');
    expect(action('Retry capability probe')).toBeNull();
    expect(action('Ready')).toBeNull();
    expect(document.querySelector<HTMLInputElement>('#custom-acp-command')?.value).toBe(
      'fixture-agent --acp'
    );
    await act(async () => action('Test command')!.click());
    expect(action('Ready')).not.toBeNull();
    expect(document.body.textContent).not.toContain('TypeScript CLI');
  });

  it('saves the selected title model after testing capabilities', async () => {
    const mode: AgentConfigDialogMode = { kind: 'edit', config: createBuiltinConfig() };
    const onSubmit = vi.fn(async () => {});
    let finishProbe!: (response: Awaited<ReturnType<RefreshCapabilities>>) => void;
    const onRefreshCapabilities: RefreshCapabilities = () =>
      new Promise((resolve) => {
        finishProbe = resolve;
      });
    const renderMachine = (machine: MachineViewMeta) =>
      renderDialog(mode, machine, onSubmit, undefined, onRefreshCapabilities);

    await renderMachine(createMachine('Workstation'));
    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>('button[aria-label="Test agent capabilities"]')!
        .click();
    });
    await renderMachine(createTitleConfigMachine());
    await act(async () => {
      finishProbe({
        type: 'machine/acp-capabilities-refresh_response',
        machineId,
        configId: kimiConfigId,
        cliType: 'builtin',
        agentType: 'kimi',
        success: true,
      });
    });

    const modelTrigger = Array.from(document.body.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Kimi K2'
    );
    expect(modelTrigger).toBeDefined();
    await act(async () => {
      modelTrigger?.click();
    });
    await act(async () => {
      getTitleModelOptionByText('Kimi K2 Turbo').dispatchEvent(
        new MouseEvent('click', { bubbles: true })
      );
    });

    await act(async () => {
      Array.from(document.body.querySelectorAll('button'))
        .find((button) => button.textContent?.trim() === 'Save')!
        .click();
    });
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        titleGeneration: {
          configOptionValues: { model: 'kimi-k2-turbo', reasoning_effort: 'low' },
        },
      })
    );
  });

  it('saves a normalized title reasoning effort after the title model changes', async () => {
    const onSubmit = vi.fn(async () => {});
    const config = createBuiltinConfig({
      titleGeneration: {
        configOptionValues: {
          model: 'kimi-k2-turbo',
          reasoning_effort: 'ultra',
        },
      },
    });

    await renderDialog({ kind: 'edit', config }, createTitleConfigMachine(), onSubmit);

    expect(document.body.textContent).toContain('Title generation');

    const saveButton = Array.from(document.body.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Save'
    );
    expect(saveButton).toBeDefined();
    await act(async () => {
      saveButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        titleGeneration: {
          configOptionValues: {
            model: 'kimi-k2-turbo',
            reasoning_effort: 'medium',
          },
        },
      })
    );
  });

  it('blocks submit and skips binary probe when target cloud machine is still provisioning', async () => {
    const onSubmit = vi.fn(async () => {});
    const onCheckBinaryStatus = vi.fn(async () => ({ status: 'installed' as const }));
    store.set(setWorkspaceCloudMachinesAtom, {
      workspaceId: 'ws-test',
      machines: [
        {
          id: 'cm-prov',
          workspaceId: 'ws-test',
          lodyMachineId: machineId,
          displayName: 'Cloud Box',
          shape: 'm-4',
          appliedShape: null,
          lifecycleState: 'provisioning',
          powerState: 'waking',
          provisionStage: 'booting_daemon',
          provisionStartedAt: 1,
          region: 'iad',
          lastWokenAt: null,
          lastError: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });

    await renderDialog(
      {
        kind: 'create',
        initialForm: {
          name: 'Kimi on Cloud',
          cliType: 'builtin',
          agentType: 'kimi',
        },
      },
      { ...createMachine('Cloud Box'), protocolCapabilities: undefined, hostType: 'cloud' },
      onSubmit,
      onCheckBinaryStatus
    );

    expect(document.body.textContent).toContain('Starting Lody daemon…');
    expect(document.body.textContent).toContain(
      'Agent configuration will become available once this cloud machine finishes creating.'
    );
    expect(onCheckBinaryStatus).not.toHaveBeenCalled();
    const createBtn = Array.from(document.body.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Create'
    );
    expect(createBtn?.disabled).toBe(true);
  });

  it('defers binary probe while a ready cloud machine is sleeping and runs it once real presence comes online', async () => {
    const onSubmit = vi.fn(async () => {});
    const onCheckBinaryStatus = vi.fn(async () => ({ status: 'installed' as const }));
    store.set(setWorkspaceCloudMachinesAtom, {
      workspaceId: 'ws-test',
      machines: [
        {
          id: 'cm-sleep',
          workspaceId: 'ws-test',
          lodyMachineId: machineId,
          displayName: 'Cloud Box',
          shape: 'm-4',
          appliedShape: 'm-4',
          lifecycleState: 'ready',
          powerState: 'asleep',
          provisionStage: null,
          provisionStartedAt: null,
          region: 'iad',
          lastWokenAt: null,
          lastError: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });

    await renderDialog(
      {
        kind: 'create',
        initialForm: {
          name: 'Kimi on Cloud',
          cliType: 'builtin',
          agentType: 'kimi',
        },
      },
      { ...createMachine('Cloud Box'), hostType: 'cloud' },
      onSubmit,
      onCheckBinaryStatus
    );

    expect(document.body.textContent).toContain('Waking cloud machine…');
    expect(onCheckBinaryStatus).not.toHaveBeenCalled();

    await act(async () => {
      const instanceId = 'daemon' as LodyPresenceInstanceId;
      store.set(setLodyPresenceStatesAtom, {
        [getLodyMachinePresenceKey(machineId, instanceId)]: {
          kind: 'machine',
          machineId,
          instanceId,
          updatedAt: Date.now(),
        },
      });
    });

    expect(onCheckBinaryStatus).toHaveBeenCalledWith({
      machineId,
      agentType: 'kimi',
    });
  });

  it('defaults first Claude provider to Machine default, second to New isolated account, hides binary override, and saves profileSharedAssets', async () => {
    const firstSaved: AgentConfigSubmitPayload[] = [];
    const capableMachine = createMachine('Workstation', {
      agentAccountProfiles: 1,
      providerSetup: 1,
    });
    await renderDialog(
      {
        kind: 'create',
        initialForm: { name: 'Claude 1', cliType: 'builtin', agentType: 'claude' },
      },
      capableMachine,
      async (payload) => {
        firstSaved.push(payload);
      },
      undefined,
      undefined,
      undefined,
      undefined,
      []
    );

    const defaultTabFirst = Array.from(document.querySelectorAll('[role=tab]')).find(
      (tab) => tab.textContent === 'Machine default'
    );
    const isolatedTabFirst = Array.from(document.querySelectorAll('[role=tab]')).find(
      (tab) => tab.textContent === 'New isolated account'
    );
    expect(defaultTabFirst?.getAttribute('aria-selected')).toBe('true');
    expect(isolatedTabFirst?.getAttribute('aria-selected')).toBe('false');
    expect(document.querySelector('#builtin-runtime-path')).not.toBeNull();
    expect(document.querySelector('#profile-shared-assets')).toBeNull();

    await act(async () => {
      getPrimaryAction('Create').click();
    });
    await vi.waitFor(() => expect(firstSaved).toHaveLength(1));
    expect(firstSaved[0]?.accountProfile).toBeUndefined();
    expect(firstSaved[0]?.profileSharedAssets).toBeUndefined();

    // When another Claude config already exists, create defaults to New isolated account.
    act(() => root?.unmount());
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const secondSaved: AgentConfigSubmitPayload[] = [];
    const existingClaude: AgentConfigMeta = {
      id: claudeConfigId,
      machineId,
      name: 'Claude 1',
      cliType: 'builtin',
      agentType: 'claude',
      env: {},
    };
    await renderDialog(
      {
        kind: 'create',
        initialForm: { name: 'Claude 2', cliType: 'builtin', agentType: 'claude' },
      },
      capableMachine,
      async (payload) => {
        secondSaved.push(payload);
      },
      undefined,
      undefined,
      undefined,
      undefined,
      [existingClaude]
    );

    const isolatedTabSecond = Array.from(document.querySelectorAll('[role=tab]')).find(
      (tab) => tab.textContent === 'New isolated account'
    );
    expect(isolatedTabSecond?.getAttribute('aria-selected')).toBe('true');
    expect(document.querySelector('#builtin-runtime-path')).toBeNull();

    // Switching back to Machine default warns about shared global login.
    const defaultTabSecond = Array.from(document.querySelectorAll('[role=tab]')).find(
      (tab) => tab.textContent === 'Machine default'
    ) as HTMLElement | undefined;
    await act(async () => {
      defaultTabSecond?.click();
    });
    expect(document.body.textContent).toContain('shares its global CLI login');

    await act(async () => {
      (isolatedTabSecond as HTMLElement | undefined)?.click();
    });
    const sharedAssetsSwitch = document.querySelector(
      '#profile-shared-assets'
    ) as HTMLElement | null;
    expect(sharedAssetsSwitch).not.toBeNull();
    await act(async () => {
      sharedAssetsSwitch?.click();
    });

    // Switching to New isolated account emits accountProfile and profileSharedAssets without overrides.
    await act(async () => {
      getPrimaryAction('Create').click();
    });
    await vi.waitFor(() => expect(secondSaved).toHaveLength(1));
    expect(secondSaved[0]?.accountProfile).toMatchObject({ mode: 'oauth' });
    expect(secondSaved[0]?.profileSharedAssets).toBe(true);
    expect(secondSaved[0]?.runtimeOverrides).toBeUndefined();
  });

  it('shows runtime download progress before probing while testing DeepSeek Harness', async () => {
    let reportBinaryProgress!: (progress: {
      type: 'machine/acp-binary-progress';
      machineId: MachineId;
      agentType: string;
      status: 'downloading' | 'installed';
      version?: string;
    }) => void;
    let finishProbe!: (response: Awaited<ReturnType<RefreshCapabilities>>) => void;
    const onRefreshCapabilities: RefreshCapabilities = (args) =>
      new Promise((resolve) => {
        reportBinaryProgress = (progress) => args.onBinaryProgress?.(progress);
        finishProbe = resolve;
      });

    await renderDialog(
      {
        kind: 'edit',
        config: createBuiltinConfig({
          id: 'cfg-deepseek' as AgentConfigId,
          name: 'DeepSeek Harness',
          agentType: 'deepseek',
        }),
      },
      createMachine('Workstation'),
      vi.fn(async () => {}),
      undefined,
      onRefreshCapabilities
    );

    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Refresh agent capabilities"], button[aria-label="Test agent capabilities"]'
        )!
        .click();
    });
    expect(document.body.textContent).toContain('Probing');

    await act(async () => {
      reportBinaryProgress({
        type: 'machine/acp-binary-progress',
        machineId,
        agentType: 'deepseek',
        status: 'downloading',
        version: '0.3.0-rc.4',
      });
    });
    expect(document.body.textContent).toContain('Downloading');

    await act(async () => {
      reportBinaryProgress({
        type: 'machine/acp-binary-progress',
        machineId,
        agentType: 'deepseek',
        status: 'installed',
        version: '0.3.0-rc.4',
      });
    });
    expect(document.body.textContent).toContain('Probing');

    await act(async () => {
      finishProbe({
        type: 'machine/acp-capabilities-refresh_response',
        machineId,
        configId: 'cfg-deepseek' as AgentConfigId,
        cliType: 'builtin',
        agentType: 'deepseek',
        success: true,
      });
    });
  });
});
