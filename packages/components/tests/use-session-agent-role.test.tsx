// @vitest-environment jsdom

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_AGENT_ROLE_EMOJI } from '@lody/shared';
import type {
  AgentConfigId,
  AgentConfigMeta,
  AgentRole,
  AgentRoleId,
  MachineId,
  SessionId,
} from '@lody/shared';

const catalog = vi.hoisted(() => ({
  roles: [] as AgentRole[],
  agentConfigs: [] as AgentConfigMeta[],
  synced: true,
}));

vi.mock('jotai', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useAtomValue: () => catalog.agentConfigs,
}));

vi.mock('../src/hooks/use-workspace-agent-roles', () => ({
  useWorkspaceAgentRoles: () => ({ roles: catalog.roles, synced: catalog.synced }),
  useAgentRoleAvailability: () => ({ resolve: () => ({ kind: 'available' }) }),
}));

import {
  useSessionAgentRole,
  type SessionAgentRoleControl,
} from '../src/hooks/use-session-agent-role';
import type {
  AcpConfigOptionSelector,
  AcpConfigOptionValue,
} from '../src/components/shared/acp-selector-options';
import { resolveProgrammaticTurnAgentRole } from '../src/lib/composer-agent-roles';
import {
  sessionAgentRoleDurableSnapshotAtomFamily,
  sessionAgentRoleSelectionAtomFamily,
} from '../src/atoms/session-agent-roles';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const role = (id: string, modelId: string): AgentRole => ({
  v: 1,
  id: id as AgentRoleId,
  revision: 1,
  name: id,
  visibility: 'private',
  ownerUserId: 'user-1',
  machineId: 'machine-1' as MachineId,
  agentConfigId: 'agent-1' as AgentConfigId,
  runConfig: { modelId },
  createdAt: Date.UTC(2026, 7, 25),
  updatedAt: Date.UTC(2026, 7, 25),
});

const agentConfig = {
  id: 'agent-1',
  name: 'Codex',
  machineId: 'machine-1',
  cliType: 'builtin',
  agentType: 'codex',
} as AgentConfigMeta;

describe('useSessionAgentRole', () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;
  let control: SessionAgentRoleControl | null = null;
  let hookProps: {
    sessionId: string;
    provenanceRoleId?: AgentRoleId;
    durableRoleId?: AgentRoleId | null;
    durableRoleRevision?: number;
    durableSourceTurnKey?: string;
    durableKnownSourceTurnKeys?: readonly string[];
    durableRoleReady?: boolean;
    runConfigHasUserEdits?: boolean;
    selectedModelId: string | null;
    planMode?: boolean;
    configOptionSelectors?: ReadonlyArray<AcpConfigOptionSelector>;
    configOptionValues?: Record<string, AcpConfigOptionValue | undefined>;
    onConfigOptionChange?: (
      configId: string,
      value: AcpConfigOptionValue,
      options?: { preserveUnlisted?: boolean }
    ) => void;
  };

  function Harness() {
    control = useSessionAgentRole({
      sessionId: hookProps.sessionId as SessionId,
      provenanceRoleId: hookProps.provenanceRoleId,
      durableRoleId: hookProps.durableRoleId,
      durableRoleRevision: hookProps.durableRoleRevision,
      durableSourceTurnKey: hookProps.durableSourceTurnKey,
      durableKnownSourceTurnKeys: hookProps.durableKnownSourceTurnKeys,
      durableRoleReady: hookProps.durableRoleReady,
      runConfigHasUserEdits: hookProps.runConfigHasUserEdits,
      machineId: 'machine-1' as MachineId,
      agentConfigId: 'agent-1' as AgentConfigId,
      selectedModelId: hookProps.selectedModelId,
      modeOptions: [],
      selectedModeId: null,
      configOptionSelectors: hookProps.configOptionSelectors ?? [],
      configOptionValues:
        hookProps.configOptionValues ??
        (hookProps.planMode === undefined ? {} : { plan_mode: hookProps.planMode }),
      onConfigOptionChange: hookProps.onConfigOptionChange,
    });
    return null;
  }

  const render = async ({
    sessionId = 'session-1',
    provenanceRoleId,
    durableRoleId,
    durableRoleRevision,
    durableSourceTurnKey,
    durableKnownSourceTurnKeys,
    durableRoleReady,
    runConfigHasUserEdits,
    selectedModelId = 'model-1',
    planMode,
    configOptionSelectors,
    configOptionValues,
    onConfigOptionChange,
  }: {
    sessionId?: string;
    provenanceRoleId?: AgentRoleId;
    durableRoleId?: AgentRoleId | null;
    durableRoleRevision?: number;
    durableSourceTurnKey?: string;
    durableKnownSourceTurnKeys?: readonly string[];
    durableRoleReady?: boolean;
    runConfigHasUserEdits?: boolean;
    selectedModelId?: string | null;
    planMode?: boolean;
    configOptionSelectors?: ReadonlyArray<AcpConfigOptionSelector>;
    configOptionValues?: Record<string, AcpConfigOptionValue | undefined>;
    onConfigOptionChange?: (
      configId: string,
      value: AcpConfigOptionValue,
      options?: { preserveUnlisted?: boolean }
    ) => void;
  }) => {
    hookProps = {
      sessionId,
      provenanceRoleId,
      durableRoleId,
      durableRoleRevision,
      durableSourceTurnKey,
      durableKnownSourceTurnKeys,
      durableRoleReady,
      runConfigHasUserEdits,
      selectedModelId,
      planMode,
      configOptionSelectors,
      configOptionValues,
      onConfigOptionChange,
    };
    await act(async () => root?.render(createElement(Harness)));
  };

  beforeEach(() => {
    sessionAgentRoleSelectionAtomFamily.remove('session-1' as SessionId);
    sessionAgentRoleSelectionAtomFamily.remove('session-2' as SessionId);
    sessionAgentRoleDurableSnapshotAtomFamily.remove('session-1' as SessionId);
    sessionAgentRoleDurableSnapshotAtomFamily.remove('session-2' as SessionId);
    catalog.roles = [];
    catalog.agentConfigs = [agentConfig];
    catalog.synced = true;
    control = null;
    hookProps = { sessionId: 'session-1', selectedModelId: 'model-1' };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root?.unmount());
    root = null;
    container?.remove();
    container = null;
  });

  it('preserves Role identity and memory through Plan toggles and navigation', async () => {
    const planner = role('role-1', 'model-1');
    planner.runConfig = {
      ...planner.runConfig,
      configOptionValues: { plan_mode: true },
      memory: { providerId: 'nowledge', memoryId: 'planner' },
    };
    catalog.roles = [planner];
    await render({ provenanceRoleId: planner.id, planMode: true });
    await act(async () => control?.onSelect(planner.id));
    await render({ provenanceRoleId: planner.id, planMode: false, runConfigHasUserEdits: true });
    expect(control?.selectedRoleId).toBe(planner.id);
    expect(control?.turnSelection).toMatchObject({
      agentRoleId: planner.id,
      agentRoleRevision: planner.revision,
      memory: planner.runConfig.memory,
    });
    await act(async () => root?.unmount());
    root = createRoot(container!);
    await render({ provenanceRoleId: planner.id, planMode: false });
    expect(control?.selectedRoleId).toBe(planner.id);
    await render({ provenanceRoleId: planner.id, planMode: true });
    expect(control?.selectedRoleId).toBe(planner.id);
    await act(async () => control?.onSelect(null));
    await render({ provenanceRoleId: planner.id, planMode: false });
    expect(control?.turnSelection).toBeNull();
  });

  it('shows the creating Role after the workspace catalog loads', async () => {
    const provenanceRoleId = 'role-1' as AgentRoleId;
    await render({ provenanceRoleId });
    expect(control?.selectedRoleId).toBeNull();

    catalog.roles = [role('role-1', 'model-1')];
    await render({ provenanceRoleId });

    expect(control?.selectedRoleId).toBe(provenanceRoleId);
  });

  it('keeps an explicit None selection and scopes it to the current session', async () => {
    const provenanceRoleId = 'role-1' as AgentRoleId;
    catalog.roles = [role('role-1', 'model-1')];
    await render({ provenanceRoleId });
    expect(control?.selectedRoleId).toBe(provenanceRoleId);

    await act(async () => control?.onSelect(null));
    expect(control?.selectedRoleId).toBeNull();

    await render({ provenanceRoleId });
    expect(control?.selectedRoleId).toBeNull();

    await render({ sessionId: 'session-2', provenanceRoleId });
    expect(control?.selectedRoleId).toBe(provenanceRoleId);
  });

  it('keeps explicit Role choices independently while switching Sessions', async () => {
    catalog.roles = [role('role-1', 'model-1'), role('role-2', 'model-1')];
    await render({ sessionId: 'session-1' });
    await act(async () => control?.onSelect('role-1' as AgentRoleId));
    expect(control?.selectedRoleId).toBe('role-1');

    await render({ sessionId: 'session-2' });
    await act(async () => control?.onSelect('role-2' as AgentRoleId));
    expect(control?.selectedRoleId).toBe('role-2');

    await render({ sessionId: 'session-1' });
    expect(control?.selectedRoleId).toBe('role-1');
  });

  it('restores from the latest durable Turn and lets a newer Turn supersede a local draft', async () => {
    catalog.roles = [role('role-1', 'model-1'), role('role-2', 'model-1')];
    await render({
      durableRoleId: 'role-1' as AgentRoleId,
      durableRoleRevision: 1,
      durableSourceTurnKey: 'turn:turn-1',
    });
    expect(control?.selectedRoleId).toBe('role-1');

    await act(async () => control?.onSelect('role-2' as AgentRoleId));
    expect(control?.selectedRoleId).toBe('role-2');

    await render({ durableRoleId: null, durableSourceTurnKey: 'turn:turn-2' });
    expect(control?.selectedRoleId).toBeNull();

    // Consuming the superseded draft is permanent: if a queue item disappears
    // and the resolver returns to the old history source, role-2 cannot revive.
    await render({
      durableRoleId: 'role-1' as AgentRoleId,
      durableRoleRevision: 1,
      durableSourceTurnKey: 'turn:turn-1',
    });
    expect(control?.selectedRoleId).toBe('role-1');
  });

  it('keeps a history-based draft visible while the Session doc remount hydrates', async () => {
    catalog.roles = [role('role-1', 'model-1'), role('role-2', 'model-1')];
    await render({
      durableRoleId: 'role-1' as AgentRoleId,
      durableRoleRevision: 1,
      durableSourceTurnKey: 'turn:turn-1',
    });
    await act(async () => control?.onSelect('role-2' as AgentRoleId));

    await act(async () => root?.unmount());
    root = createRoot(container!);
    await render({ durableRoleReady: false });
    expect(control?.selectedRoleId).toBe('role-2');

    await render({
      durableRoleId: 'role-1' as AgentRoleId,
      durableRoleRevision: 1,
      durableSourceTurnKey: 'turn:turn-1',
      durableRoleReady: true,
    });
    expect(control?.selectedRoleId).toBe('role-2');
  });

  it('does not mistake transient hydration defaults for manual Role drift', async () => {
    catalog.roles = [role('role-special', 'model-special')];
    await render({
      durableRoleId: 'role-special' as AgentRoleId,
      durableRoleRevision: 1,
      durableSourceTurnKey: 'turn:turn-1',
      selectedModelId: 'model-special',
    });

    await act(async () => root?.unmount());
    root = createRoot(container!);
    await render({ durableRoleReady: false, selectedModelId: 'provider-default' });

    expect(control?.selectedRoleId).toBe('role-special');
    expect(control?.turnSelection).toEqual({
      agentRoleId: 'role-special',
      agentRoleRevision: 1,
      agentRoleSnapshot: {
        id: 'role-special',
        revision: 1,
        name: 'role-special',
        emoji: DEFAULT_AGENT_ROLE_EMOJI,
      },
    });
  });

  it('keeps an unsent Role through queue lifecycle and older backfill', async () => {
    catalog.roles = [role('role-1', 'model-1'), role('role-2', 'model-1')];
    await render({
      durableRoleId: 'role-1' as AgentRoleId,
      durableRoleRevision: 1,
      durableSourceTurnKey: 'turn:turn-2',
      durableKnownSourceTurnKeys: ['turn:turn-2', 'turn:turn-1'],
    });
    await act(async () => control?.onSelect('role-2' as AgentRoleId));

    // Older backfill extends the lineage without changing its current Turn.
    await render({
      durableRoleId: 'role-1' as AgentRoleId,
      durableRoleRevision: 1,
      durableSourceTurnKey: 'turn:turn-2',
      durableKnownSourceTurnKeys: ['turn:turn-2', 'turn:turn-1', 'turn:turn-0'],
    });
    expect(control?.selectedRoleId).toBe('role-2');

    // Falling back to an older Turn that was already known is not a new Turn.
    await render({
      durableRoleId: 'role-1' as AgentRoleId,
      durableRoleRevision: 1,
      durableSourceTurnKey: 'turn:turn-1',
      durableKnownSourceTurnKeys: ['turn:turn-1'],
    });
    expect(control?.selectedRoleId).toBe('role-2');
  });

  it('preserves durable Role metadata while its catalog row is still syncing', async () => {
    catalog.synced = false;
    catalog.roles = [];
    await render({
      durableRoleId: 'role-1' as AgentRoleId,
      durableRoleRevision: 5,
      durableSourceTurnKey: 'turn:turn-1',
    });
    expect(control?.selectedRoleId).toBeNull();
    expect(control?.turnSelection).toEqual({
      agentRoleId: 'role-1',
      agentRoleRevision: 5,
    });

    await render({
      durableRoleId: 'role-1' as AgentRoleId,
      durableRoleRevision: 5,
      durableSourceTurnKey: 'turn:turn-1',
      runConfigHasUserEdits: true,
      selectedModelId: 'model-2',
    });
    expect(control?.turnSelection).toBeNull();
    expect(
      resolveProgrammaticTurnAgentRole({
        composer: control?.turnSelection,
        durableRoleId: 'role-1' as AgentRoleId,
        durableRoleRevision: 5,
        durableMemory: { providerId: 'nowledge-mem', memoryId: 'synthetic-memory' },
      })
    ).toBeNull();
  });

  it('does not name the provenance Role after its run config changes', async () => {
    const provenanceRoleId = 'role-1' as AgentRoleId;
    catalog.roles = [role('role-1', 'model-1')];

    await render({ provenanceRoleId, selectedModelId: 'model-2' });

    expect(control?.selectedRoleId).toBeNull();
  });

  it('applies custom-agent Role config model first with preserveUnlisted and keeps per-model effort', async () => {
    const customRole: AgentRole = {
      ...role('role-custom', 'model-1'),
      runConfig: {
        configOptionValues: {
          thought_level: 'xhigh',
          model: 'B',
        },
      },
    };
    catalog.roles = [customRole];
    const effortSelector: AcpConfigOptionSelector = {
      configId: 'thought_level',
      category: 'thought_level',
      label: 'Thinking Level',
      type: 'select',
      currentValue: 'medium',
      options: [
        { value: 'medium', label: 'Medium' },
        { value: 'high', label: 'High' },
      ],
    };
    const modelSelector: AcpConfigOptionSelector = {
      configId: 'model',
      category: 'model',
      label: 'Model',
      type: 'select',
      currentValue: 'A',
      options: [{ value: 'A', label: 'A' }],
    };

    for (const selectors of [[effortSelector, modelSelector], [effortSelector]]) {
      const calls: Array<[string, AcpConfigOptionValue, { preserveUnlisted?: boolean } | undefined]> =
        [];
      await render({
        selectedModelId: null,
        configOptionSelectors: selectors,
        configOptionValues: { model: 'A', thought_level: 'medium' },
        onConfigOptionChange: (configId, value, options) => {
          calls.push([configId, value, options]);
        },
      });
      await act(async () => control?.onSelect(customRole.id));
      expect(calls).toEqual([
        ['model', 'B', { preserveUnlisted: true }],
        ['thought_level', 'xhigh', undefined],
      ]);
    }
  });
});
