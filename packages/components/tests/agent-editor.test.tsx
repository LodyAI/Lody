// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  getMachineRoomId,
  machineFlockKeys,
  serializeMachineFlockKey,
  toOwnerAgentConfigView,
  type AgentConfigControlOperation,
  type AgentConfigControlResult,
  type AgentConfigId,
  type AgentConfigMeta,
  type MachineId,
  type MachineMeta,
  type MachineViewMeta,
  type WorkspaceId,
} from '@lody/shared';
import { userAtom } from '../src/atoms';
import { machineMetaCacheAtom } from '../src/atoms/doc-meta';
import { setMachineFlockRowsForMachineAtom } from '../src/atoms/machine-flock';
import { runtimeAtom, type WorkspaceRuntime } from '../src/atoms/runtime';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } from '../src/atoms/workspace-context';
import type { AgentConfigDialogMode } from '../src/components/settings/agent-config-dialog';
import { useAgentEditor } from '../src/components/settings/use-agent-editor';
import { useAgentPermissionDefault } from '../src/hooks/use-agent-permission-default';
import { initI18n } from '../src/i18n';
import { toastManager } from '../src/lib/toast';

const SECRET = 'SYNTHETIC_AGENT_KEY';
const machineId = 'machine-1' as MachineId;
const machine = { id: machineId, name: 'Studio' } as MachineViewMeta;
const held: AgentConfigMeta = {
  id: 'agent-1' as AgentConfigId,
  machineId,
  name: 'Old agent',
  description: undefined,
  cliType: 'custom',
  agentType: 'custom-old',
  customAcp: { command: 'old-agent', args: ['--acp'] },
  env: { API_KEY: SECRET, ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425' },
};
const { customAcp: _command, ...displayed } = { ...held, env: {} };

let root: Root;
let store: ReturnType<typeof createStore>;
let operations: AgentConfigControlOperation[];
let opened: AgentConfigDialogMode[];
let reviewOutcome: AgentConfigControlResult;

function Host({ config }: { config: AgentConfigMeta }) {
  const { openEditor, reviewDialog } = useAgentEditor((_machine, mode) => opened.push(mode));
  return (
    <>
      <button type="button" onClick={() => void openEditor(machine, config)}>
        Open
      </button>
      {reviewDialog}
    </>
  );
}

const press = (label: string) =>
  act(async () => {
    Array.from(document.querySelectorAll('button'))
      .find((button) => button.textContent?.trim() === label)!
      .click();
  });

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  );
  await initI18n('en');
  operations = [];
  opened = [];
  reviewOutcome = { ok: true, id: held.id };
  store = createStore();
  store.set(runtimeAtom, {
    workspaceId: 'workspace-editor' as WorkspaceId,
    workspaceSlug: 'editor',
    contentMode: 'e2ee',
    requestMachineAgentConfig: async (_id: MachineId, operation: AgentConfigControlOperation) => {
      operations.push(operation);
      const view = [toOwnerAgentConfigView(held, 7)];
      return operation.action === 'list'
        ? { ok: true, configs: view, pendingReview: view }
        : reviewOutcome;
    },
  } as unknown as WorkspaceRuntime);
  store.set(currentWorkspaceIdAtom, 'workspace-editor' as WorkspaceId);
  store.set(currentWorkspaceSlugAtom, 'editor');
  const container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

const render = (config: AgentConfigMeta) =>
  act(async () =>
    root.render(
      <Provider store={store}>
        <Host config={config} />
      </Provider>
    )
  );

it('opens the configuration its machine holds, not the displayed row', async () => {
  await render(displayed);
  await press('Open');
  expect(opened).toMatchObject([
    {
      kind: 'edit',
      config: { customAcp: { command: 'old-agent' }, env: {} },
      edit: { revision: 7, keepEnv: ['API_KEY', 'ANTHROPIC_BASE_URL'] },
    },
  ]);
});

it('shows what an old Agent runs before its owner keeps it, and asks for new keys', async () => {
  await render({ ...displayed, needsReview: true });
  await press('Open');
  const text = document.body.textContent!;
  expect(opened).toEqual([]);
  expect(text).toContain('old-agent --acp');
  expect(text).toContain('API_KEY');
  expect(text).toContain('ANTHROPIC_BASE_URL');
  expect(text).toContain('Create new keys at your provider');
  expect(text).not.toContain(SECRET);
  expect(text).not.toContain('127.0.0.1:3425');
  await press('Keep');
  expect(operations.at(-1)).toMatchObject({
    action: 'review',
    id: held.id,
    expectedRevision: 7,
    decision: 'keep',
  });
  expect(document.querySelector('[data-testid="machine-agent-review"]')).toBeNull();
});

it('closes at once and offers the same decision again when it was not stored', async () => {
  reviewOutcome = { ok: false, code: 'unavailable', error: 'timeout' };
  await render({ ...displayed, needsReview: true });
  await press('Open');
  const addToast = vi.spyOn(toastManager, 'add');
  await press('Remove');
  expect(document.querySelector('[data-testid="machine-agent-review"]')).toBeNull();
  const failure = addToast.mock.lastCall?.[0];
  addToast.mockRestore();
  expect(failure?.description).toContain('The machine did not answer');
  reviewOutcome = { ok: true, id: held.id };
  await act(async () => failure?.actionProps?.onClick?.({} as never));
  const decisions = operations.filter((operation) => operation.action === 'review');
  expect(decisions).toHaveLength(2);
  expect(decisions[1]).toMatchObject({ id: held.id, expectedRevision: 7, decision: 'remove' });
});

it("does not ask another member's machine to change a default permission", async () => {
  store.set(userAtom, { id: 'member' } as never);
  store.set(machineMetaCacheAtom, {
    [getMachineRoomId(machineId)]: {
      id: machineId,
      name: 'Studio',
      ownerUserId: 'owner',
      protocolCapabilities: { machineAgentConfig: 1 },
    } as MachineMeta,
  });
  const key = machineFlockKeys.agentConfig(held.id);
  store.set(setMachineFlockRowsForMachineAtom, {
    workspaceId: 'workspace-editor' as WorkspaceId,
    machineId,
    rows: { [serializeMachineFlockKey(key)]: { key, value: displayed } },
  });
  function PermissionHost() {
    const permission = useAgentPermissionDefault(held.id);
    return (
      <button type="button" onClick={() => permission?.onChange({ kind: 'modeId' }, 'ask')}>
        Use
      </button>
    );
  }
  await act(async () =>
    root.render(
      <Provider store={store}>
        <PermissionHost />
      </Provider>
    )
  );
  await press('Use');
  expect(operations).toEqual([]);
});
