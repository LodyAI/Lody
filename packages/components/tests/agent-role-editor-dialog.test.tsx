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
  AgentRoleForm: ({
    value,
    onChange,
    onAddAgent,
  }: {
    value: AgentRoleFormValue;
    onChange: (next: AgentRoleFormValue) => void;
    onAddAgent?: (machineId: MachineId) => void;
  }) => (
    <>
      <button type="button" onClick={() => onChange({ ...value, name: 'Changed name' })}>
        Make dirty
      </button>
      <button type="button" onClick={() => onAddAgent?.(machineId)}>
        Add agent
      </button>
    </>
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
              <AgentRoleEditorDialog
                editor={current}
                accessibleRoles={[]}
                onChange={setCurrent}
                onClose={() => setCurrent(null)}
                source="settings"
              />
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

describe('AgentRoleForm deferred validation', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(async () => {
    await initI18n('en');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    document.body.innerHTML = '';
  });

  it('keeps untouched create forms calm, reveals errors on blur or submit, and focuses the first invalid field', async () => {
    const { AgentRoleForm: RealAgentRoleForm } = await vi.importActual<
      typeof import('../src/components/settings/agent-role-form')
    >('../src/components/settings/agent-role-form');
    const onSubmit = vi.fn();

    await act(async () =>
      root.render(
        <RealAgentRoleForm
          value={{
            ...EMPTY_AGENT_ROLE_FORM_VALUE,
            name: '',
            activeMachineId: machineId,
            targets: [createAgentRoleTargetFormValue(machineId)],
          }}
          onChange={() => {}}
          machines={[{ machineId, label: 'Build machine', online: true }]}
          agentConfigs={[
            {
              agentConfigId: 'config-1' as import('@lody/shared').AgentConfigId,
              label: 'Codex',
            },
          ]}
          selectorOptions={null}
          issues={[]}
          errors={['name_required', 'agent_config_required']}
          onSubmit={onSubmit}
          onCancel={() => {}}
        />
      )
    );

    const nameInput = container.querySelector<HTMLInputElement>('input[aria-label="Name"]')!;
    const agentConfigTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Agent config"]'
    )!;
    const submitButton = container.querySelector<HTMLButtonElement>('button[type="submit"]')!;

    expect(container.querySelectorAll('[aria-invalid="true"]')).toHaveLength(0);
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(0);
    expect(submitButton.disabled).toBe(false);

    // Blurring an empty name reveals only the name error.
    await act(async () => {
      nameInput.focus();
      nameInput.blur();
    });
    expect(nameInput.getAttribute('aria-invalid')).toBe('true');
    expect(agentConfigTrigger.getAttribute('aria-invalid')).toBeNull();
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(container.textContent).toContain('Give this role a name.');

    // Submitting with errors blocks save, reveals remaining errors, and focuses Name first.
    const form = container.querySelector('form')!;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(nameInput);
    expect(agentConfigTrigger.getAttribute('aria-invalid')).toBe('true');
    expect(container.textContent).toContain('Select an agent config.');
  });

  it('expands and focuses an incomplete target agent config when name is valid on submit', async () => {
    const { AgentRoleForm: RealAgentRoleForm } = await vi.importActual<
      typeof import('../src/components/settings/agent-role-form')
    >('../src/components/settings/agent-role-form');
    const onSubmit = vi.fn();

    function Harness() {
      const [formValue, setFormValue] = useState<AgentRoleFormValue>({
        ...EMPTY_AGENT_ROLE_FORM_VALUE,
        name: 'Reviewer',
        activeMachineId: null,
        targets: [createAgentRoleTargetFormValue(machineId)],
      });
      return (
        <RealAgentRoleForm
          value={formValue}
          onChange={setFormValue}
          machines={[{ machineId, label: 'Build machine', online: true }]}
          agentConfigs={[
            {
              agentConfigId: 'config-1' as import('@lody/shared').AgentConfigId,
              label: 'Codex',
            },
          ]}
          selectorOptions={null}
          issues={[]}
          errors={['agent_config_required']}
          onSubmit={onSubmit}
          onCancel={() => {}}
        />
      );
    }

    await act(async () => root.render(<Harness />));
    expect(container.querySelectorAll('[aria-invalid="true"]')).toHaveLength(0);
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(0);

    const form = container.querySelector('form')!;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(onSubmit).not.toHaveBeenCalled();
    const agentConfigTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Agent config"]'
    )!;
    expect(agentConfigTrigger).toBeTruthy();
    expect(agentConfigTrigger.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(agentConfigTrigger);
  });

  it('reveals missing-machine error only after removing a target or submitting', async () => {
    const { AgentRoleForm: RealAgentRoleForm } = await vi.importActual<
      typeof import('../src/components/settings/agent-role-form')
    >('../src/components/settings/agent-role-form');
    const onSubmit = vi.fn();

    await act(async () =>
      root.render(
        <RealAgentRoleForm
          value={{
            ...EMPTY_AGENT_ROLE_FORM_VALUE,
            name: 'Reviewer',
            activeMachineId: null,
            targets: [],
          }}
          onChange={() => {}}
          machines={[{ machineId, label: 'Build machine', online: true }]}
          agentConfigs={[]}
          selectorOptions={null}
          issues={[]}
          errors={['machine_required']}
          onSubmit={onSubmit}
          onCancel={() => {}}
        />
      )
    );

    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).toContain('Select a machine');

    const form = container.querySelector('form')!;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Add the role to at least one machine.');
  });

  it('scopes agent-config touched state per machine and expands collapsed targets on alias_taken submit', async () => {
    const { AgentRoleForm: RealAgentRoleForm } = await vi.importActual<
      typeof import('../src/components/settings/agent-role-form')
    >('../src/components/settings/agent-role-form');
    const machineTwo = 'machine-2' as MachineId;
    const onSubmit = vi.fn();

    function MultiMachineHarness() {
      const [formValue, setFormValue] = useState<AgentRoleFormValue>({
        ...EMPTY_AGENT_ROLE_FORM_VALUE,
        name: 'Reviewer',
        activeMachineId: machineId,
        targets: [createAgentRoleTargetFormValue(machineId)],
      });
      return (
        <>
          <button
            type="button"
            data-add-second
            onClick={() =>
              setFormValue((prev) => ({
                ...prev,
                activeMachineId: machineTwo,
                targets: [...prev.targets, createAgentRoleTargetFormValue(machineTwo)],
              }))
            }
          >
            Add second
          </button>
          <RealAgentRoleForm
            value={formValue}
            onChange={setFormValue}
            machines={[
              { machineId, label: 'Build machine', online: true },
              { machineId: machineTwo, label: 'Remote box', online: true },
            ]}
            agentConfigs={[
              {
                agentConfigId: 'config-1' as import('@lody/shared').AgentConfigId,
                label: 'Codex',
              },
            ]}
            selectorOptions={null}
            issues={[]}
            errors={['agent_config_required']}
            onSubmit={onSubmit}
            onCancel={() => {}}
          />
        </>
      );
    }

    await act(async () => root.render(<MultiMachineHarness />));

    // Blur Machine 1's agent config trigger -> marks Machine 1 invalid.
    const trigger1 = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Agent config"]'
    )!;
    await act(async () => {
      trigger1.focus();
      trigger1.blur();
    });
    expect(trigger1.getAttribute('aria-invalid')).toBe('true');

    // Adding untouched Machine 2 must stay calm (not inherit Machine 1's touched state).
    await act(async () => container.querySelector<HTMLButtonElement>('[data-add-second]')!.click());
    const trigger2 = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Agent config"]'
    )!;
    expect(trigger2.getAttribute('aria-invalid')).toBeNull();

    // Collapsing targets with alias_taken and submitting expands and focuses the offending alias.
    function AliasHarness() {
      const [formValue, setFormValue] = useState<AgentRoleFormValue>({
        ...EMPTY_AGENT_ROLE_FORM_VALUE,
        name: 'Reviewer',
        activeMachineId: null,
        targets: [
          {
            ...createAgentRoleTargetFormValue(machineId),
            agentConfigId: 'config-1' as import('@lody/shared').AgentConfigId,
          },
          {
            ...createAgentRoleTargetFormValue(machineTwo),
            agentConfigId: 'config-1' as import('@lody/shared').AgentConfigId,
            alias: 'dup-alias',
          },
        ],
      });
      return (
        <RealAgentRoleForm
          value={formValue}
          onChange={setFormValue}
          machines={[
            { machineId, label: 'Build machine', online: true },
            { machineId: machineTwo, label: 'Remote box', online: true },
          ]}
          agentConfigs={[
            {
              agentConfigId: 'config-1' as import('@lody/shared').AgentConfigId,
              label: 'Codex',
            },
          ]}
          selectorOptions={null}
          issues={[]}
          errors={['alias_taken']}
          onSubmit={onSubmit}
          onCancel={() => {}}
        />
      );
    }

    await act(async () => root.render(<AliasHarness />));
    const form = container.querySelector('form')!;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(onSubmit).not.toHaveBeenCalled();
    const aliasInput = container.querySelector<HTMLInputElement>('input[value="dup-alias"]');
    expect(aliasInput).toBeTruthy();
    expect(aliasInput?.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(aliasInput);
  });
});
