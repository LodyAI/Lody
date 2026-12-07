// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentRoleId, MachineId } from '@lody/shared';
import { initI18n } from '../src/i18n';
import {
  createAgentRoleTargetFormValue,
  EMPTY_AGENT_ROLE_FORM_VALUE,
  type AgentRoleFormValue,
} from '../src/lib/agent-role-form';
import {
  AgentRoleEditorDialog,
  type AgentRoleEditorState,
} from '../src/components/settings/agent-role-editor-dialog';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const machineId = 'machine-1' as MachineId;
const mocks = vi.hoisted(() => ({
  opens: [] as Array<{ tab: string; options?: unknown }>,
}));
vi.mock('../src/hooks/use-open-settings', () => ({
  useOpenSettings: () => ({
    openSettings: (tab: string, options?: unknown) => {
      mocks.opens.push({ tab, options });
    },
  }),
}));
vi.mock('../src/hooks/use-visible-machine-metas', () => ({
  useVisibleMachineMetas: () => ({
    machines: new Map([[machineId, { id: machineId, name: 'Build machine' }]]),
  }),
}));
vi.mock('../src/hooks/use-workspace-agent-roles', () => ({
  useWorkspaceAgentRoleActions: () => ({ upsert: vi.fn() }),
}));
vi.mock('../src/hooks/use-acp-selector-options', () => ({
  useAcpSelectorOptions: () => ({}),
}));
vi.mock('../src/hooks/use-memory-associations', () => ({
  useMemoryAssociations: () => ({ entries: [] }),
}));
vi.mock('../src/lib/posthog-context', () => ({ usePostHog: () => null }));
vi.mock('../src/components/settings/agent-role-form', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/components/settings/agent-role-form')>()),
  AgentRoleForm: ({ onAddAgent }: { onAddAgent?: (machineId: MachineId) => void }) => (
    <button type="button" onClick={() => onAddAgent?.(machineId)}>
      Add agent
    </button>
  ),
}));

const value = (name = 'Reviewer'): AgentRoleFormValue => ({
  ...EMPTY_AGENT_ROLE_FORM_VALUE,
  name,
  activeMachineId: machineId,
  targets: [createAgentRoleTargetFormValue(machineId)],
});
const editor = (name = 'Reviewer'): AgentRoleEditorState => ({
  mode: 'add',
  roleId: 'role-1' as AgentRoleId,
  value: value(name),
});

describe('AgentRoleEditorDialog leave guard', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(async () => {
    await initI18n('en');
    mocks.opens.length = 0;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    document.body.innerHTML = '';
  });

  const renderHarness = async () => {
    await act(async () =>
      root.render(
        (() => {
          function Harness() {
            const [current, setCurrent] = useState<AgentRoleEditorState | null>(editor());
            return (
              <>
                <button
                  type="button"
                  onClick={() =>
                    setCurrent((existing) =>
                      existing ? { ...existing, value: value('Changed name') } : existing
                    )
                  }
                >
                  Make dirty
                </button>
                <AgentRoleEditorDialog
                  editor={current}
                  accessibleRoles={[]}
                  onChange={setCurrent}
                  onClose={() => setCurrent(null)}
                  source="settings"
                />
              </>
            );
          }
          return <Harness />;
        })()
      )
    );
  };
  const clickText = async (text: string) => {
    const button = [...document.body.querySelectorAll('button')].find(
      (candidate) => candidate.textContent === text
    );
    expect(button, text).toBeTruthy();
    await act(async () => button!.click());
  };

  it('navigates directly when the draft is pristine', async () => {
    await renderHarness();
    await clickText('Add agent');
    expect(document.body.textContent).not.toContain('Leave without saving?');
    expect(mocks.opens).toEqual([{ tab: 'agents', options: { machineId } }]);
  });

  it('confirms before discarding a changed draft', async () => {
    await renderHarness();
    await clickText('Make dirty');
    await clickText('Add agent');
    expect(document.body.textContent).toContain('Leave without saving?');
    expect(mocks.opens).toEqual([]);
    await clickText('Leave');
    expect(mocks.opens).toEqual([{ tab: 'agents', options: { machineId } }]);
  });
});
