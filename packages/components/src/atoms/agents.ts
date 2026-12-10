import { internalExtensionsFeatureEnabledAtom } from './settings';
import { isMagpieGatewayUrl } from '@lody/shared';
import { atom } from 'jotai';
import {
  AGENT_CONFIG_DOC_PREFIX,
  assertManagedAgentAccountProfileConfig,
  encodeAgentAccountProfileConfig,
  getMachineFlockAgentConfigs,
  getMachineFlockProviderSetups,
  getMachineFlockDocId,
  getServerNow,
  hasBuiltinRuntimeOverrideValues,
  isAgentBrandId,
  supportsBuiltinProviderSetup,
  isBuiltinRuntimeOverrides,
  isCustomAcpLaunchSpec,
  isLoroRepoDocDeleted,
  machineFlockKeys,
  projectMachineAgentRow,
  findBuiltinAgentOptOutToRetract,
  planBuiltinAgentOptOutForDeletedConfig,
  readMachineFlockRowsFromFlock,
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
  type ProviderSetupCancellation,
  type ProviderSetupTask,
  type TitleGenerationConfig,
  getAgentConfigRoomId,
} from '@lody/shared';
import { atomFamily } from 'jotai/utils';
import { agentConfigMetaCacheAtom } from './doc-meta';
import {
  machineFlockRowsByWorkspaceAtom,
  setMachineFlockRowsForMachineAtom,
} from './machine-flock';
import { activeWorkspaceRuntimeAtom, type WorkspaceRuntime } from './runtime';
import {
  agentsLiveOnMachine,
  controlMachineAgents,
  patchMachineAgent,
  readMachineAgentView,
  saveMachineAgent,
  type AgentConfigPatch,
  type MachineAgentEdit,
} from '@/lib/machine-agent-control';

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export async function writeAgentConfigToMachineFlock(
  runtime: WorkspaceRuntime,
  config: AgentConfigMeta
): Promise<MachineFlockRowMap> {
  if (agentsLiveOnMachine(runtime))
    throw new Error('Agents of an encrypted workspace are saved on their machine');
  const flockDocId = getMachineFlockDocId(runtime.workspaceId, config.machineId);
  const key = machineFlockKeys.agentConfig(config.id);
  assertManagedAgentAccountProfileConfig(config);
  await runtime.writer.flockRowPut(flockDocId, key, encodeAgentAccountProfileConfig(config));
  // The write goes through the writer seam (in local-first mode the CLI is the
  // sole author and the row syncs back into the local mirror asynchronously).
  // Read back the current rows from the local mirror and overlay the just-written
  // row so the optimistic jotai cache reflects it immediately in both modes.
  const handle = await runtime.repo.openFlockDoc(flockDocId);
  const rows: MachineFlockRowMap = {
    ...readMachineFlockRowsFromFlock(handle.flock),
    [serializeMachineFlockKey(key)]: { key, value: config },
  };
  // Adding a builtin provider explicitly retracts the earlier removal. Check the
  // local mirror first so the steady state (no opt-out) costs no extra writer round trip.
  const optOutKey = findBuiltinAgentOptOutToRetract(rows, config);
  if (optOutKey) {
    await runtime.writer.flockRowDelete(flockDocId, optOutKey);
    delete rows[serializeMachineFlockKey(optOutKey)];
  }
  return rows;
}

async function deleteAgentConfigFromMachineFlock(
  runtime: WorkspaceRuntime,
  config: AgentConfigMeta
): Promise<MachineFlockRowMap> {
  const flockDocId = getMachineFlockDocId(runtime.workspaceId, config.machineId);
  const key = machineFlockKeys.agentConfig(config.id);
  const handle = await runtime.repo.openFlockDoc(flockDocId);
  const rows: MachineFlockRowMap = { ...readMachineFlockRowsFromFlock(handle.flock) };
  // The delete is a hard delete and leaves no trace of the row, so a managed builtin
  // provider needs its own removal record; otherwise the next CLI startup only sees
  // "not in the list", treats it as never created and adds it back. Record first, then
  // delete, so an interruption cannot degrade into "removed but not remembered".
  const optOut = planBuiltinAgentOptOutForDeletedConfig(rows, config, getServerNow());
  if (optOut) {
    await runtime.writer.flockRowPut(flockDocId, optOut.key, optOut.value);
    rows[serializeMachineFlockKey(optOut.key)] = optOut;
  }
  await runtime.writer.flockRowDelete(flockDocId, key);
  delete rows[serializeMachineFlockKey(key)];
  return rows;
}

async function writeProviderSetupToMachineFlock(
  runtime: WorkspaceRuntime,
  setup: ProviderSetupTask
): Promise<MachineFlockRowMap> {
  const flockDocId = getMachineFlockDocId(runtime.workspaceId, setup.machineId);
  const key = machineFlockKeys.providerSetup(setup.id);
  assertManagedAgentAccountProfileConfig(setup.config);
  await runtime.writer.flockRowPut(flockDocId, key, {
    ...setup,
    config: encodeAgentAccountProfileConfig(setup.config),
  });
  const handle = await runtime.repo.openFlockDoc(flockDocId);
  return {
    ...readMachineFlockRowsFromFlock(handle.flock),
    [serializeMachineFlockKey(key)]: { key, value: setup },
  };
}

async function cancelProviderSetupInMachineFlock(
  runtime: WorkspaceRuntime,
  setup: ProviderSetupTask,
  optimisticRows: MachineFlockRowMap
): Promise<MachineFlockRowMap> {
  const flockDocId = getMachineFlockDocId(runtime.workspaceId, setup.machineId);
  const cancelledAt = getServerNow();
  const cancellation: ProviderSetupCancellation = {
    v: 1,
    id: setup.id,
    machineId: setup.machineId,
    cancelledAt,
  };
  const cancellationKey = machineFlockKeys.providerSetupCancellation(setup.id);
  const setupKey = machineFlockKeys.providerSetup(setup.id);
  const configKey = machineFlockKeys.agentConfig(setup.id);

  // The durable marker is the cancellation accept boundary. The target CLI can
  // reconcile both rows from it even if either best-effort cleanup is interrupted.
  // Nothing is read from the mirror before it, so the boundary is never delayed.
  await runtime.writer.flockRowPut(flockDocId, cancellationKey, cancellation);

  const handle = await runtime.repo.openFlockDoc(flockDocId);
  const rows: MachineFlockRowMap = {
    ...readMachineFlockRowsFromFlock(handle.flock),
    ...optimisticRows,
    [serializeMachineFlockKey(cancellationKey)]: {
      key: cancellationKey,
      value: cancellation,
    },
  };
  // Once the setup is published as an agentConfig, cancelling is the user removing this
  // provider and needs the same removal record as deleting it from the list, or the next
  // CLI startup adds it back.
  const publishedConfigs = getMachineFlockAgentConfigs(rows);
  const optOut =
    setup.id in publishedConfigs
      ? planBuiltinAgentOptOutForDeletedConfig(rows, publishedConfigs[setup.id], cancelledAt)
      : null;
  if (optOut) {
    await runtime.writer.flockRowPut(flockDocId, optOut.key, optOut.value);
    rows[serializeMachineFlockKey(optOut.key)] = optOut;
  }
  await Promise.allSettled([
    runtime.writer.flockRowDelete(flockDocId, setupKey),
    runtime.writer.flockRowDelete(flockDocId, configKey),
  ]);

  delete rows[serializeMachineFlockKey(setupKey)];
  delete rows[serializeMachineFlockKey(configKey)];
  return rows;
}

/**
 * Agent config meta as persisted before the machine-association refactor.
 * Exposed for the one-shot migration in `useAgentConfigMigration` only.
 */
export type LegacyAgentConfigMeta = Omit<AgentConfigMeta, 'machineId'>;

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
 * Configs without `machineId` are treated as legacy and filtered out here —
 * they surface only through `getLegacyAgentConfigsAtom` for the migration.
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

function buildLegacyAgentConfigMeta(roomId: string, raw: unknown): LegacyAgentConfigMeta | null {
  const parsed = parseAgentConfigRaw(roomId, raw);
  if (!parsed || parsed.machineId) return null;
  return {
    id: parsed.id,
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

/**
 * Pre-refactor `AgentConfigMeta` values that have no `machineId` yet. Fed into
 * the one-shot migration hook; do not render directly in the UI.
 */
export const getLegacyAgentConfigsAtom = atom((get) => {
  const cache = get(agentConfigMetaCacheAtom);
  return Object.entries(cache)
    .map(([roomId, meta]) => buildLegacyAgentConfigMeta(roomId, meta))
    .filter((c): c is LegacyAgentConfigMeta => c !== null);
});

export type CreateAgentConfigInput = AgentConfigMeta;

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
  /** Required to change an Agent its machine owns; see `loadMachineAgentForEdit`. */
  edit?: MachineAgentEdit;
};

/** Saves an editor's whole configuration. Returns the new revision when its machine owns it. */
export const cmdSubmitAgentConfigAtom = atom(
  null,
  async (get, set, input: SubmitAgentConfigInput): Promise<number | undefined> => {
    const { config, isNew, setup, edit } = input;
    const runtime = get(activeWorkspaceRuntimeAtom);
    if (!runtime) throw new Error('Runtime not ready');
    if (!agentsLiveOnMachine(runtime)) {
      if (!isNew) await set(cmdUpdateAgentConfigAtom, config);
      else if (setup) await set(cmdCreateProviderSetupAtom, config);
      else await set(cmdCreateAgentConfigAtom, config);
      return undefined;
    }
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
    if (!agentsLiveOnMachine(runtime)) {
      await set(cmdUpdateAgentConfigAtom, { ...config, ...patch(config) } as AgentConfigMeta);
      return;
    }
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

export const cmdCreateAgentConfigAtom = atom(
  null,
  async (get, _set, config: CreateAgentConfigInput) => {
    const runtime = get(activeWorkspaceRuntimeAtom);
    if (!runtime) throw new Error('Runtime not ready');
    if (!config.machineId) throw new Error('machineId is required to create an agent config');
    if (agentsLiveOnMachine(runtime)) {
      await _set(cmdSubmitAgentConfigAtom, { config, isNew: true });
      return config.id;
    }
    const rows = await writeAgentConfigToMachineFlock(runtime, config);
    // Replace rather than merge: merge cannot drop a key, so a retracted opt-out would
    // linger in the cache until the next sync.
    _set(setMachineFlockRowsForMachineAtom, {
      workspaceId: runtime.workspaceId,
      machineId: config.machineId,
      rows,
    });
    return config.id;
  }
);

export const cmdCreateProviderSetupAtom = atom(null, async (get, set, config: AgentConfigMeta) => {
  const runtime = get(activeWorkspaceRuntimeAtom);
  if (!runtime) throw new Error('Runtime not ready');
  if (
    config.cliType !== 'builtin' ||
    !supportsBuiltinProviderSetup(config.agentType) ||
    hasBuiltinRuntimeOverrideValues(config.runtimeOverrides)
  ) {
    throw new Error('Provider setup is not supported for this agent');
  }
  if (agentsLiveOnMachine(runtime)) {
    await set(cmdSubmitAgentConfigAtom, { config, isNew: true, setup: true });
    return config.id;
  }
  const setup = queuedSetup(config);
  const rows = await writeProviderSetupToMachineFlock(runtime, setup);
  set(setMachineFlockRowsForMachineAtom, {
    workspaceId: runtime.workspaceId,
    machineId: setup.machineId,
    rows,
    mode: 'merge',
  });
  return setup.id;
});

export const cmdRetryProviderSetupAtom = atom(null, async (get, set, setupId: AgentConfigId) => {
  const runtime = get(activeWorkspaceRuntimeAtom);
  if (!runtime) throw new Error('Runtime not ready');
  const setup = get(getAllProviderSetupsAtom).find((entry) => entry.id === setupId);
  if (!setup) return;
  const { failureCode: _failureCode, ...retryableSetup } = setup;
  const next: ProviderSetupTask = {
    ...retryableSetup,
    status: 'queued',
    attempt: setup.attempt + 1,
    updatedAt: getServerNow(),
  };
  if (agentsLiveOnMachine(runtime)) {
    await controlMachineAgents(runtime, setup.machineId, {
      action: 'setup-retry',
      operationId: crypto.randomUUID(),
      id: setupId,
    });
    set(showMachineAgentRowAtom, { key: machineFlockKeys.providerSetup(setupId), value: next });
    return;
  }
  const rows = await writeProviderSetupToMachineFlock(runtime, next);
  set(setMachineFlockRowsForMachineAtom, {
    workspaceId: runtime.workspaceId,
    machineId: next.machineId,
    rows,
    mode: 'merge',
  });
});

export const deleteProviderSetupAtom = atom(null, async (get, set, setupId: AgentConfigId) => {
  const runtime = get(activeWorkspaceRuntimeAtom);
  if (!runtime) throw new Error('Runtime not ready');
  const setup = get(getAllProviderSetupsAtom).find((entry) => entry.id === setupId);
  if (!setup) return;
  if (agentsLiveOnMachine(runtime)) {
    await controlMachineAgents(runtime, setup.machineId, {
      action: 'setup-cancel',
      operationId: crypto.randomUUID(),
      id: setupId,
    });
    set(hideMachineAgentAtom, setup);
    return;
  }
  const optimisticRows =
    get(machineFlockRowsByWorkspaceAtom)[String(runtime.workspaceId)]?.[String(setup.machineId)] ??
    {};
  const rows = await cancelProviderSetupInMachineFlock(runtime, setup, optimisticRows);
  set(setMachineFlockRowsForMachineAtom, {
    workspaceId: runtime.workspaceId,
    machineId: setup.machineId,
    rows,
  });
});

export const deleteAgentConfigAtom = atom(null, async (get, _set, configId: AgentConfigId) => {
  const runtime = get(activeWorkspaceRuntimeAtom);
  if (!runtime) throw new Error('Runtime not ready');
  const config = get(getAllAgentConfigAtom).find((entry) => entry.id === configId);
  if (agentsLiveOnMachine(runtime)) {
    if (!config) return;
    if (config.needsReview) {
      const { revision } = await readMachineAgentView(runtime, config, 'pendingReview');
      await _set(cmdReviewMachineAgentAtom, { config, revision, decision: 'remove' });
      return;
    }
    const { revision } = await readMachineAgentView(runtime, config);
    await controlMachineAgents(runtime, config.machineId, {
      action: 'delete',
      operationId: crypto.randomUUID(),
      id: configId,
      expectedRevision: revision,
    });
    _set(hideMachineAgentAtom, config);
    return;
  }
  if (config) {
    const rows = await deleteAgentConfigFromMachineFlock(runtime, config);
    _set(setMachineFlockRowsForMachineAtom, {
      workspaceId: runtime.workspaceId,
      machineId: config.machineId,
      rows,
    });
  }
  await runtime.writer.deleteDoc(getAgentConfigRoomId(configId));
});

export const cmdUpdateAgentConfigAtom = atom(null, async (get, _set, config: AgentConfigMeta) => {
  const runtime = get(activeWorkspaceRuntimeAtom);
  if (!runtime) throw new Error('Runtime not ready');
  if (agentsLiveOnMachine(runtime))
    throw new Error('A displayed Agent is not its whole configuration');
  const roomId = getAgentConfigRoomId(config.id);
  const existing = await runtime.repo.getDocMeta(roomId);
  const rows = await writeAgentConfigToMachineFlock(runtime, config);
  _set(setMachineFlockRowsForMachineAtom, {
    workspaceId: runtime.workspaceId,
    machineId: config.machineId,
    rows,
    mode: 'merge',
  });
  if (!isLoroRepoDocDeleted(existing)) {
    await runtime.writer.deleteDoc(roomId);
  }
});
