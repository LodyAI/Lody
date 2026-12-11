// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  toOwnerAgentConfigView,
  type AgentConfigControlOperation,
  type AgentConfigControlResult,
  type AgentConfigId,
  type AgentConfigMeta,
  type MachineId,
  type MachineViewMeta,
  type WorkspaceId,
} from '@lody/shared';
import { runtimeAtom, type WorkspaceRuntime } from '../src/atoms/runtime';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } from '../src/atoms/workspace-context';
import type { AgentConfigDialogMode } from '../src/components/settings/agent-config-dialog';
import { useAgentEditor } from '../src/components/settings/use-agent-editor';
import { initI18n } from '../src/i18n';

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
  env: { API_KEY: SECRET },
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
      config: { customAcp: { command: 'old-agent' } },
      edit: { revision: 7, keepEnv: ['API_KEY'] },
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
  expect(text).toContain('Create new keys at your provider');
  expect(text).not.toContain(SECRET);
  await press('Keep');
  expect(operations.at(-1)).toMatchObject({
    action: 'review',
    id: held.id,
    expectedRevision: 7,
    decision: 'keep',
  });
  expect(document.querySelector('[data-testid="machine-agent-review"]')).toBeNull();
});

it('stays open and says why when the decision was not stored', async () => {
  reviewOutcome = { ok: false, code: 'unavailable', error: 'timeout' };
  await render({ ...displayed, needsReview: true });
  await press('Open');
  await press('Remove');
  expect(document.querySelector('[role="alert"]')?.textContent).toContain(
    'The machine did not answer'
  );
});
