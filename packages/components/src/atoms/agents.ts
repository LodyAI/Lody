import { internalExtensionsFeatureEnabledAtom } from './settings';
import { isMagpieGatewayUrl } from '@lody/shared';
import { atom } from 'jotai';
import {
  AGENT_CONFIG_DOC_PREFIX,
  assertManagedAgentAccountProfileConfig,
  getMachineFlockAgentConfigs,
  getMachineFlockProviderSetups,
  getServerNow,
  hasBuiltinRuntimeOverrideValues,
  isAgentBrandId,
  supportsBuiltinProviderSetup,
  isBuiltinRuntimeOverrides,
  isCustomAcpLaunchSpec,
  isLoroRepoDocDeleted,
  machineFlockKeys,
  projectMachineAgentRow,
  serializeMachineFlockKey,
  type AgentBrandId,
  type AgentConfigId,
  type AgentConfigCliType,
  type AgentConfigMeta,
  type AcpConfigOptionValue,
  type CustomAcpLaunchSpec,
  type BuiltinRuntimeOverrides,
  type MachineFlockRow,
  type MachineFlockRowMap,
  type MachineId,
  type ProviderSetupTask,
  type TitleGenerationConfig,
} from '@lody/shared';
import { atomFamily } from 'jotai/utils';
import { agentConfigMetaCacheAtom } from './doc-meta';
import {
  machineFlockRowsByWorkspaceAtom,
  setMachineFlockRowsForMachineAtom,
} from './machine-flock';
import { activeWorkspaceRuntimeAtom } from './runtime';
import {
  controlMachineAgents,
  patchMachineAgent,
  readMachineAgentView,
  saveMachineAgent,
  type AgentConfigPatch,
  type MachineAgentEdit,
} from '@/lib/machine-agent-control';

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

type ParsedConfigRaw = {
  id: AgentConfigId;
  name: string;
  description: string | undefined;
  cliType: AgentConfigCliType;
  agentType: string;
  customAcp?: CustomAcpLaunchSpec;
  runtimeOverrides?: BuiltinRuntimeOverrides;
  magpieGatewayUrl?: string;
  env: Record<string, string>;
  prompt: string;
  titleGeneration?: TitleGenerationConfig;
  machineId?: MachineId;
  brandId?: AgentBrandId;
};

function parseAgentConfigRaw(roomId: string, raw: unknown): ParsedConfigRaw | null {
  if (!isPlainObject(raw)) return null;
  if (isLoroRepoDocDeleted(raw)) return null;
  const name = typeof raw.name === 'string' ? raw.name : null;
  const cliType = raw.cliType;
  const agentType = typeof raw.agentType === 'string' ? raw.agentType.trim() : '';
  if (!name || !agentType) return null;
  if (cliType !== 'builtin' && cliType !== 'registry' && cliType !== 'custom') return null;
  const customAcp = isCustomAcpLaunchSpec(raw.customAcp) ? raw.customAcp : undefined;
  if (cliType === 'custom' && !customAcp) return null;
  const runtimeOverrides = isBuiltinRuntimeOverrides(raw.runtimeOverrides)
    ? raw.runtimeOverrides
    : undefined;

  let titleGeneration: TitleGenerationConfig | undefined;
  if (isPlainObject(raw.titleGeneration)) {
    const tc = raw.titleGeneration;
    const configOptionValues = isPlainObject(tc.configOptionValues)
      ? (tc.configOptionValues as Record<string, AcpConfigOptionValue>)
      : undefined;
    if (configOptionValues) {
      titleGeneration = { configOptionValues };
    }
  }

  const machineIdRaw = raw.machineId;
  const machineId =
    typeof machineIdRaw === 'string' && machineIdRaw.trim().length > 0
      ? (machineIdRaw as MachineId)
      : undefined;

  return {
    id:
      (raw.id as AgentConfigId) ?? (roomId.slice(AGENT_CONFIG_DOC_PREFIX.length) as AgentConfigId),
    name,
    description: typeof raw.description === 'string' ? raw.description : undefined,
    cliType: cliType as AgentConfigCliType,
    agentType,
    customAcp,
    runtimeOverrides,
    magpieGatewayUrl: isMagpieGatewayUrl(raw.magpieGatewayUrl) ? raw.magpieGatewayUrl : undefined,
    env: isPlainObject(raw.env) ? (raw.env as Record<string, string>) : {},
    prompt: typeof raw.prompt === 'string' ? raw.prompt : '',
    titleGeneration,
    machineId,
    brandId: isAgentBrandId(raw.brandId) ? raw.brandId : undefined,
  };
}

/**
 * Returns a fully-resolved `AgentConfigMeta` (with `machineId`) or `null`.
 * Records without `machineId` predate machine-scoped Agents; no machine can run them.
 */
function buildAgentConfigMeta(roomId: string, raw: unknown): AgentConfigMeta | null {
  const parsed = parseAgentConfigRaw(roomId, raw);
  if (!parsed || !parsed.machineId) return null;
  return {
    id: parsed.id,
    machineId: parsed.machineId,
    name: parsed.name,
    description: parsed.description,
    cliType: parsed.cliType,
    agentType: parsed.agentType,
    customAcp: parsed.customAcp,
    runtimeOverrides: parsed.runtimeOverrides,
    magpieGatewayUrl: parsed.magpieGatewayUrl,
    env: parsed.env,
    prompt: parsed.prompt,
    titleGeneration: parsed.titleGeneration,
    brandId: parsed.brandId,
  };
}

function getMergedAgentConfigMap(
  loroRepoMetaCache: Record<string, AgentConfigMeta>,
  machineFlockRowsByMachineId: Record<string, MachineFlockRowMap> | undefined
): Map<AgentConfigId, AgentConfigMeta> {
  const byId = new Map<AgentConfigId, AgentConfigMeta>();
  for (const [roomId, meta] of Object.entries(loroRepoMetaCache)) {
    const config = buildAgentConfigMeta(roomId, meta);
    if (config) {
      byId.set(config.id, config);
    }
  }

  for (const rows of Object.values(machineFlockRowsByMachineId ?? {})) {
    for (const config of Object.values(getMachineFlockAgentConfigs(rows))) {
      byId.set(config.id, config);
    }
  }
  return byId;
}

export const getAgentMetaByIdAtomFamily = atomFamily((agentId?: AgentConfigId) =>
  atom((get) => {
    if (!agentId) return null;
    const runtime = get(activeWorkspaceRuntimeAtom);
    const machineFlockRowsByWorkspace = get(machineFlockRowsByWorkspaceAtom);
    return (
      getMergedAgentConfigMap(
        get(agentConfigMetaCacheAtom),
        runtime ? machineFlockRowsByWorkspace[String(runtime.workspaceId)] : undefined
      ).get(agentId) ??
      (get(workflowCatalogAtom)?.workspaceId === runtime?.workspaceId
        ? get(workflowCatalogAtom)?.providers.find((c) => c.id === agentId)
        : undefined) ??
      null
    );
  })
);

type WorkflowCatalog = {
  workspaceId: string;
  providers: AgentConfigMeta[];
  servers: import('@lody/shared').WorkspaceMcpServerMeta[];
} | null;
const workflowCatalogStateAtom = atom<WorkflowCatalog>(null);
export const workflowCatalogAtom = atom(
  (get) => (get(internalExtensionsFeatureEnabledAtom) ? get(workflowCatalogStateAtom) : null),
  (_get, set, value: WorkflowCatalog) => set(workflowCatalogStateAtom, value)
);
export const getAllAgentConfigAtom = atom((get) => {
  const runtime = get(activeWorkspaceRuntimeAtom);
  const machineFlockRowsByWorkspace = get(machineFlockRowsByWorkspaceAtom);
  return [
    ...getMergedAgentConfigMap(
      get(agentConfigMetaCacheAtom),
      runtime ? machineFlockRowsByWorkspace[String(runtime.workspaceId)] : undefined
    ).values(),
    ...(get(workflowCatalogAtom)?.workspaceId === runtime?.workspaceId
      ? (get(workflowCatalogAtom)?.providers ?? [])
      : []),
  ];
});

/** What a conversation may start with; an Agent waiting for its owner's review cannot run. */
export const getRunnableAgentConfigsAtom = atom((get) =>
  get(getAllAgentConfigAtom).filter((config) => !config.needsReview)
);

export const getAllAgentConfigIdsAtom = atom((get) => get(getAllAgentConfigAtom).map((c) => c.id));

export const getAgentConfigsByMachineAtomFamily = atomFamily((machineId?: MachineId) =>
  atom((get) => {
    if (!machineId) return [] as AgentConfigMeta[];
    return get(getAllAgentConfigAtom).filter((c) => c.machineId === machineId);
  })
);

export const getAllProviderSetupsAtom = atom((get) => {
  const runtime = get(activeWorkspaceRuntimeAtom);
  if (!runtime) return [] as ProviderSetupTask[];
  const rowsByMachine = get(machineFlockRowsByWorkspaceAtom)[String(runtime.workspaceId)];
  const byId = new Map<AgentConfigId, ProviderSetupTask>();
  for (const rows of Object.values(rowsByMachine ?? {})) {
    for (const setup of Object.values(getMachineFlockProviderSetups(rows))) {
      byId.set(setup.id, setup);
    }
  }
  return [...byId.values()];
});

export const getProviderSetupsByMachineAtomFamily = atomFamily((machineId?: MachineId) =>
  atom((get) => {
    if (!machineId) return [] as ProviderSetupTask[];
    return get(getAllProviderSetupsAtom).filter((setup) => setup.machineId === machineId);
  })
);

/** Shows an accepted change until the machine's own row arrives. Never written to the document. */
const showMachineAgentRowAtom = atom(null, (get, set, row: MachineFlockRow) => {
  const runtime = get(activeWorkspaceRuntimeAtom);
  const shown = projectMachineAgentRow(row);
  if (!runtime || !shown) return;
  const { machineId } = row.value as { machineId: MachineId };
  set(setMachineFlockRowsForMachineAtom, {
    workspaceId: runtime.workspaceId,
    machineId,
    rows: { [serializeMachineFlockKey(shown.key)]: shown },
    mode: 'merge',
  });
});

const hideMachineAgentAtom = atom(
  null,
  (get, set, { id, machineId }: Pick<AgentConfigMeta, 'id' | 'machineId'>) => {
    const runtime = get(activeWorkspaceRuntimeAtom);
    if (!runtime) return;
    const rows = {
      ...get(machineFlockRowsByWorkspaceAtom)[String(runtime.workspaceId)]?.[String(machineId)],
    };
    delete rows[serializeMachineFlockKey(machineFlockKeys.agentConfig(id))];
    delete rows[serializeMachineFlockKey(machineFlockKeys.providerSetup(id))];
    set(setMachineFlockRowsForMachineAtom, { workspaceId: runtime.workspaceId, machineId, rows });
  }
);

const queuedSetup = (config: AgentConfigMeta): ProviderSetupTask => {
  const now = getServerNow();
  return {
    v: 1,
    id: config.id,
    machineId: config.machineId,
    config,
    status: 'queued',
    attempt: 1,
    createdAt: now,
    updatedAt: now,
  };
};

export type SubmitAgentConfigInput = {
  config: AgentConfigMeta;
  isNew: boolean;
  /** Prepare the runtime before the new Agent becomes selectable. */
  setup?: boolean;
  /** Required to change an existing Agent; see `loadMachineAgentForEdit`. */
  edit?: MachineAgentEdit;
};

/** Saves an editor's whole configuration on its machine and returns the new revision. */
export const cmdSubmitAgentConfigAtom = atom(
  null,
  async (get, set, input: SubmitAgentConfigInput): Promise<number | undefined> => {
    const { config, isNew, setup, edit } = input;
    const runtime = get(activeWorkspaceRuntimeAtom);
    if (!runtime) throw new Error('Runtime not ready');
    if (!isNew && !edit)
      throw new Error('An edit must start from the configuration on its machine');
    assertManagedAgentAccountProfileConfig(config);
    // A draft whose setup has finished is an Agent by now, and the machine gave it a revision.
    const published = isNew && get(getAllAgentConfigAtom).some((entry) => entry.id === config.id);
    const expectedRevision =
      edit?.revision ?? (published ? (await readMachineAgentView(runtime, config)).revision : null);
    const revision = await saveMachineAgent(runtime, {
      draft: {
        ...config,
        env: {
          ...Object.fromEntries((edit?.keepEnv ?? []).map((name) => [name, null])),
          ...config.env,
        },
      },
      expectedRevision,
      setup,
    });
    if (setup)
      set(showMachineAgentRowAtom, {
        key: machineFlockKeys.providerSetup(config.id),
        value: queuedSetup(config),
      });
    else
      set(showMachineAgentRowAtom, {
        key: machineFlockKeys.agentConfig(config.id),
        value: config,
      });
    return revision;
  }
);

/** Changes a few fields of an Agent that is only known from its displayed row. */
export const cmdPatchAgentConfigAtom = atom(
  null,
  async (
    get,
    set,
    input: {
      config: AgentConfigMeta;
      patch: (current: Pick<AgentConfigMeta, 'sessionDefaults'>) => AgentConfigPatch;
    }
  ): Promise<void> => {
    const { config, patch } = input;
    const runtime = get(activeWorkspaceRuntimeAtom);
    if (!runtime) throw new Error('Runtime not ready');
    const saved = await patchMachineAgent(runtime, config, patch);
    set(showMachineAgentRowAtom, {
      key: machineFlockKeys.agentConfig(config.id),
      value: { ...saved, env: {} } as unknown as AgentConfigMeta,
    });
  }
);

/** The owner's decision about an Agent that predates storage on the machine. */
export const cmdReviewMachineAgentAtom = atom(
  null,
  async (
    get,
    set,
    input: { config: AgentConfigMeta; revision: number; decision: 'keep' | 'remove' }
  ): Promise<void> => {
    const { config, revision, decision } = input;
    const runtime = get(activeWorkspaceRuntimeAtom);
    if (!runtime) throw new Error('Runtime not ready');
    await controlMachineAgents(runtime, config.machineId, {
      action: 'review',
      operationId: crypto.randomUUID(),
      id: config.id,
      expectedRevision: revision,
      decision,
    });
    if (decision === 'remove') set(hideMachineAgentAtom, config);
    else
      set(showMachineAgentRowAtom, {
        key: machineFlockKeys.agentConfig(config.id),
        value: config,
      });
  }
);

export const cmdCreateAgentConfigAtom = atom(null, async (_get, set, config: AgentConfigMeta) => {
  await set(cmdSubmitAgentConfigAtom, { config, isNew: true });
  return config.id;
});

export const cmdCreateProviderSetupAtom = atom(null, async (_get, set, config: AgentConfigMeta) => {
  if (
    config.cliType !== 'builtin' ||
    !supportsBuiltinProviderSetup(config.agentType) ||
    hasBuiltinRuntimeOverrideValues(config.runtimeOverrides)
  ) {
    throw new Error('Provider setup is not supported for this agent');
  }
  await set(cmdSubmitAgentConfigAtom, { config, isNew: true, setup: true });
  return config.id;
});

export const cmdRetryProviderSetupAtom = atom(null, async (get, set, setupId: AgentConfigId) => {
  const runtime = get(activeWorkspaceRuntimeAtom);
  if (!runtime) throw new Error('Runtime not ready');
  const setup = get(getAllProviderSetupsAtom).find((entry) => entry.id === setupId);
  if (!setup) return;
  await controlMachineAgents(runtime, setup.machineId, {
    action: 'setup-retry',
    operationId: crypto.randomUUID(),
    id: setupId,
  });
  const { failureCode: _failureCode, ...retryableSetup } = setup;
  set(showMachineAgentRowAtom, {
    key: machineFlockKeys.providerSetup(setupId),
    value: {
      ...retryableSetup,
      status: 'queued',
      attempt: setup.attempt + 1,
      updatedAt: getServerNow(),
    },
  });
});

export const deleteProviderSetupAtom = atom(null, async (get, set, setupId: AgentConfigId) => {
  const runtime = get(activeWorkspaceRuntimeAtom);
  if (!runtime) throw new Error('Runtime not ready');
  const setup = get(getAllProviderSetupsAtom).find((entry) => entry.id === setupId);
  if (!setup) return;
  await controlMachineAgents(runtime, setup.machineId, {
    action: 'setup-cancel',
    operationId: crypto.randomUUID(),
    id: setupId,
  });
  set(hideMachineAgentAtom, setup);
});

export const deleteAgentConfigAtom = atom(null, async (get, set, configId: AgentConfigId) => {
  const runtime = get(activeWorkspaceRuntimeAtom);
  if (!runtime) throw new Error('Runtime not ready');
  const config = get(getAllAgentConfigAtom).find((entry) => entry.id === configId);
  if (!config) return;
  if (config.needsReview) {
    const { revision } = await readMachineAgentView(runtime, config, 'pendingReview');
    await set(cmdReviewMachineAgentAtom, { config, revision, decision: 'remove' });
    return;
  }
  const { revision } = await readMachineAgentView(runtime, config);
  await controlMachineAgents(runtime, config.machineId, {
    action: 'delete',
    operationId: crypto.randomUUID(),
    id: configId,
    expectedRevision: revision,
  });
  set(hideMachineAgentAtom, config);
});
