import { useAtomValue, useSetAtom } from 'jotai';
import { useCallback, useMemo, useRef, useState } from 'react';
import type { AgentConfigMeta, AgentSessionDefaults, MachineId } from '@lody/shared';

import { cmdPatchAgentConfigAtom, getAllAgentConfigAtom } from '@/atoms/agents';
import { getMachineMetaMapAtom } from '@/atoms/machines';
import { useRefreshMachineAcpCapabilities } from '@/hooks/use-refresh-machine-acp-capabilities';
import { MachineAgentError } from '@/lib/machine-agent-control';

import type { Autonomy } from './catalog';
import { useDeviceCapabilities } from './device-capabilities';
import { useActiveDevice } from './machines';

/** The harness keys that map onto a real Sorbet session setting. */
export type SessionDefaultKey = 'mainModel' | 'effort' | 'autonomy';
export const SESSION_DEFAULT_KEYS: SessionDefaultKey[] = ['mainModel', 'effort', 'autonomy'];

/** Sorbet's ACP config ids; the probe's own option ids win when it reports them. */
export const SORBET_MODEL_CONFIG_ID = 'model';
export const SORBET_THOUGHT_LEVEL_CONFIG_ID = 'thought_level';
export const SORBET_PERMISSION_MODE_CONFIG_ID = 'permission_mode';

/**
 * The three autonomy cards are Sorbet's three selectable permission modes, as
 * its ACP adapter advertises them: full access carries the warning-mode id
 * `agent-full-access` (Sorbet #445), not the runtime's internal mode name.
 */
export const AUTONOMY_PERMISSION_MODE: Record<Autonomy, string> = {
  ask: 'ask',
  smart: 'auto',
  auto: 'agent-full-access',
};
/** The internal name runtimes before that rename still advertise and store. */
export const SORBET_LEGACY_FULL_ACCESS_PERMISSION_MODE = 'full-access';
const PERMISSION_MODE_AUTONOMY = Object.fromEntries(
  Object.entries(AUTONOMY_PERMISSION_MODE).flatMap(([autonomy, mode]) =>
    autonomy === 'auto'
      ? [
          [mode, autonomy],
          [SORBET_LEGACY_FULL_ACCESS_PERMISSION_MODE, autonomy],
        ]
      : [[mode, autonomy]]
  )
) as Record<string, Autonomy>;

const isSorbet = (config: Pick<AgentConfigMeta, 'cliType' | 'agentType'>) =>
  config.cliType === 'builtin' && config.agentType === 'sorbet';

/** Each machine's Lody Agent Provider: the lowest id, as the bridge resolves it. */
export function sorbetConfigsByMachine(configs: AgentConfigMeta[]) {
  const byMachine = new Map<MachineId, AgentConfigMeta>();
  for (const config of [...configs].filter(isSorbet).sort((a, b) => a.id.localeCompare(b.id))) {
    if (!byMachine.has(config.machineId)) byMachine.set(config.machineId, config);
  }
  return byMachine;
}

interface ConfigIds {
  model: string;
  effort: string;
}

export function readSessionDefault(
  defaults: AgentSessionDefaults | undefined,
  key: SessionDefaultKey,
  ids: ConfigIds,
  fallbackModelId?: string
): string | undefined {
  const values = defaults?.configOptionValues ?? {};
  const read = (id: string) =>
    typeof values[id] === 'string' ? (values[id] as string) : undefined;
  const storedModel = read(ids.model) ?? defaults?.modelId;
  if (key === 'mainModel') return storedModel;
  if (key === 'effort') {
    const activeModel = storedModel ?? fallbackModelId;
    const perModel = activeModel
      ? defaults?.modelConfigOptionValues?.[activeModel]?.[ids.effort]
      : undefined;
    if (typeof perModel === 'string') return perModel;
    if (!activeModel || !storedModel || activeModel === storedModel) {
      return read(ids.effort);
    }
    return undefined;
  }
  const mode = read(SORBET_PERMISSION_MODE_CONFIG_ID);
  return mode ? PERMISSION_MODE_AUTONOMY[mode] : undefined;
}

export function writeSessionDefault(
  defaults: AgentSessionDefaults | undefined,
  key: SessionDefaultKey,
  value: string,
  ids: ConfigIds,
  fallbackModelId?: string
): AgentSessionDefaults {
  const configOptionValues = { ...defaults?.configOptionValues };
  const modelConfigOptionValues = defaults?.modelConfigOptionValues
    ? { ...defaults.modelConfigOptionValues }
    : {};
  const previousModel =
    (typeof configOptionValues[ids.model] === 'string'
      ? (configOptionValues[ids.model] as string)
      : undefined) ?? defaults?.modelId;
  const next: AgentSessionDefaults = { ...defaults, configOptionValues };
  if (key === 'mainModel') {
    if (
      previousModel &&
      typeof configOptionValues[ids.effort] === 'string' &&
      modelConfigOptionValues[previousModel]?.[ids.effort] === undefined
    ) {
      modelConfigOptionValues[previousModel] = {
        ...modelConfigOptionValues[previousModel],
        [ids.effort]: configOptionValues[ids.effort],
      };
    }
    delete configOptionValues[ids.effort];
    // Sorbet carries the model as a config option; a legacy id would only
    // switch the model a second time.
    configOptionValues[ids.model] = value;
    delete next.modelId;
  } else if (key === 'effort') {
    const targetModel = previousModel ?? fallbackModelId;
    if (targetModel) {
      modelConfigOptionValues[targetModel] = {
        ...modelConfigOptionValues[targetModel],
        [ids.effort]: value,
      };
      delete configOptionValues[ids.effort];
    } else {
      configOptionValues[ids.effort] = value;
    }
  } else {
    configOptionValues[SORBET_PERMISSION_MODE_CONFIG_ID] =
      AUTONOMY_PERMISSION_MODE[value as Autonomy] ?? value;
  }
  if (Object.keys(modelConfigOptionValues).length > 0) {
    next.modelConfigOptionValues = modelConfigOptionValues;
  } else {
    delete next.modelConfigOptionValues;
  }
  return next;
}

/** How a write failed on the selected device, in the Agent store's own vocabulary. */
export type SessionDefaultsWriteFailureCode = 'conflict' | 'not-found' | 'invalid' | 'unavailable';

export interface SessionDefaultsWriteFailure {
  machineId: MachineId;
  /** The device named the way the switcher names it, so the notice can point at it. */
  device: string;
  /** Undefined when the failure did not come from the machine's Agent store. */
  code?: SessionDefaultsWriteFailureCode;
}

export interface SessionDefaults {
  /** What the selected device shows for each key; `undefined` when nothing is known yet. */
  values: Partial<Record<SessionDefaultKey, string>>;
  /** Permission modes the selected machine's agent offers, as autonomy ids. */
  autonomyOffered: Set<Autonomy> | null;
  set: (key: SessionDefaultKey, value: string) => Promise<void>;
  /** Whether a write to the selected machine is in flight, and what the last failure was. */
  saving: boolean;
  writeFailure: SessionDefaultsWriteFailure | null;
  /** Re-attempts the last failed write on the selected device. */
  retry: () => void;
  /** False until the selected machine has a Lody Agent Provider to write to. */
  available: boolean;
}

export function useSessionDefaults(): SessionDefaults {
  const { device, devices } = useActiveDevice();
  const capabilities = useDeviceCapabilities();
  const allConfigs = useAtomValue(getAllAgentConfigAtom);
  const machines = useAtomValue(getMachineMetaMapAtom);
  const patchConfig = useSetAtom(cmdPatchAgentConfigAtom);
  const refreshCapabilities = useRefreshMachineAcpCapabilities();
  const [saving, setSaving] = useState(0);
  const [writeFailure, setWriteFailure] = useState<SessionDefaultsWriteFailure | null>(null);
  // Frame-0 optimistic writes keyed by `${machineId}:${key}` with a monotonic
  // sequence token so overlapping writes never clear a newer click's selection.
  const writeSeq = useRef(0);
  const [optimisticWrites, setOptimisticWrites] = useState<
    Record<string, { value: string; token: number }>
  >({});
  /** The last failed write, so "Retry" replays it on the selected device. */
  const missedWrite = useRef<{
    config: AgentConfigMeta;
    key: SessionDefaultKey;
    value: string;
  } | null>(null);

  const configs = useMemo(() => sorbetConfigsByMachine(allConfigs), [allConfigs]);
  const deviceConfig = device ? configs.get(device.id as MachineId) : undefined;
  const ids: ConfigIds = useMemo(
    () => ({
      model: capabilities.modelOption?.id ?? SORBET_MODEL_CONFIG_ID,
      effort: capabilities.effortOption?.id ?? SORBET_THOUGHT_LEVEL_CONFIG_ID,
    }),
    [capabilities.modelOption?.id, capabilities.effortOption?.id]
  );
  const permissionOption = capabilities.capability?.configOptions?.find(
    (option) => option.id === SORBET_PERMISSION_MODE_CONFIG_ID && option.type === 'select'
  );
  const currentDeviceModel =
    typeof capabilities.modelOption?.currentValue === 'string'
      ? capabilities.modelOption.currentValue
      : undefined;

  const agentCurrent = (key: SessionDefaultKey): string | undefined => {
    const option =
      key === 'mainModel'
        ? capabilities.modelOption
        : key === 'effort'
          ? capabilities.effortOption
          : permissionOption;
    const current = typeof option?.currentValue === 'string' ? option.currentValue : undefined;
    if (key !== 'autonomy' || !current) return current;
    return PERMISSION_MODE_AUTONOMY[current];
  };
  const deviceValue = (machineId: string | undefined, key: SessionDefaultKey) => {
    if (machineId) {
      const pending = optimisticWrites[`${machineId}:${key}`];
      if (pending !== undefined) return pending.value;
    }
    const config = machineId ? configs.get(machineId as MachineId) : undefined;
    const fallbackModel = machineId === device?.id ? currentDeviceModel : undefined;
    const stored = readSessionDefault(config?.sessionDefaults, key, ids, fallbackModel);
    return stored ?? (machineId === device?.id ? agentCurrent(key) : undefined);
  };

  const values = Object.fromEntries(
    SESSION_DEFAULT_KEYS.map((key) => [key, deviceValue(device?.id, key)])
  ) as Partial<Record<SessionDefaultKey, string>>;

  /** The name the device switcher shows for a machine, before its id. */
  const deviceLabel = useCallback(
    (machineId: MachineId) =>
      devices.find((entry) => entry.id === machineId)?.name ||
      machines.get(machineId)?.name ||
      machineId,
    [devices, machines]
  );

  const write = useCallback(
    async (config: AgentConfigMeta, key: SessionDefaultKey, value: string) => {
      const token = ++writeSeq.current;
      const entryKey = `${config.machineId}:${key}`;
      setOptimisticWrites((prev) => ({ ...prev, [entryKey]: { value, token } }));
      setSaving((count) => count + 1);
      setWriteFailure(null);
      missedWrite.current = null;
      try {
        try {
          const fallbackModel = config.machineId === device?.id ? currentDeviceModel : undefined;
          await patchConfig({
            config,
            patch: (current) => ({
              sessionDefaults: writeSessionDefault(
                current.sessionDefaults,
                key,
                value,
                ids,
                fallbackModel
              ),
            }),
          });
        } catch (error) {
          missedWrite.current = { config, key, value };
          setWriteFailure({
            machineId: config.machineId,
            device: deviceLabel(config.machineId),
            code: error instanceof MachineAgentError ? error.code : undefined,
          });
          return;
        }
        void refreshCapabilities({
          machineId: config.machineId,
          configId: config.id,
          runtimeOverrides: config.runtimeOverrides,
        }).catch(() => {});
      } finally {
        setOptimisticWrites((prev) => {
          if (prev[entryKey]?.token !== token) return prev;
          const next = { ...prev };
          delete next[entryKey];
          return next;
        });
        setSaving((count) => count - 1);
      }
    },
    [currentDeviceModel, device?.id, deviceLabel, ids, refreshCapabilities, patchConfig]
  );

  const retry = useCallback(() => {
    const missed = missedWrite.current;
    if (missed && missed.config.machineId === device?.id) {
      void write(missed.config, missed.key, missed.value);
    }
  }, [device?.id, write]);

  const set = useCallback(
    async (key: SessionDefaultKey, value: string) => {
      if (deviceConfig) await write(deviceConfig, key, value);
    },
    [deviceConfig, write]
  );

  const autonomyOffered = permissionOption
    ? new Set(
        permissionOption.options
          .map((option) => PERMISSION_MODE_AUTONOMY[option.value])
          .filter((autonomy): autonomy is Autonomy => Boolean(autonomy))
      )
    : null;

  return {
    values,
    autonomyOffered,
    set,
    saving: saving > 0,
    writeFailure: writeFailure?.machineId === device?.id ? writeFailure : null,
    retry,
    available: Boolean(deviceConfig),
  };
}
