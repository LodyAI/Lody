import { atom } from 'jotai';
import {
  importMagpieToMachine,
  isMagpieImportLink,
  parseMagpieImportLink,
  machineSupportsProtocolCapability,
  type MagpieImport,
  type MagpieTarget,
  type AgentConfigId,
} from '@lody/shared';
import { localMachineIdAtom, localCliStartingAtom } from './local-probe';
import { activeWorkspaceRuntimeAtom } from './runtime';
import { getMachineMetaMapAtom } from './machines';

export type PendingMagpieImport = MagpieImport & {
  id: string;
  configIds: Record<MagpieTarget, AgentConfigId>;
};
const magpieImportRunningAtom = atom(false);
export const pendingMagpieImportAtom = atom<PendingMagpieImport | null>(null);
export const receiveMagpieImportAtom = atom(null, (_get, set, url: string) => {
  if (!isMagpieImportLink(url)) return false;
  const parsed = parseMagpieImportLink(url);
  set(pendingMagpieImportAtom, {
    ...parsed,
    id: crypto.randomUUID(),
    configIds: {
      claude: crypto.randomUUID() as AgentConfigId,
      codex: crypto.randomUUID() as AgentConfigId,
      pi: crypto.randomUUID() as AgentConfigId,
      dsh: crypto.randomUUID() as AgentConfigId,
      kimi: crypto.randomUUID() as AgentConfigId,
      grok: crypto.randomUUID() as AgentConfigId,
      bub: crypto.randomUUID() as AgentConfigId,
      sorbet: crypto.randomUUID() as AgentConfigId,
    },
  });
  return true;
});

/** Freeze only the OS-local machine; a selected remote machine never participates. */
export const importMagpieProvidersAtom = atom(
  null,
  async (get, set, input: { requestId: string; targets: MagpieTarget[] }) => {
    const { targets } = input;
    if (get(magpieImportRunningAtom)) throw new Error('Magpie import is already running');
    const request = get(pendingMagpieImportAtom);
    const machineId = get(localMachineIdAtom);
    const runtime = get(activeWorkspaceRuntimeAtom);
    const machine = machineId ? get(getMachineMetaMapAtom).get(machineId) : undefined;
    if (
      !request ||
      request.id !== input.requestId ||
      !machineId ||
      !runtime ||
      get(localCliStartingAtom) ||
      typeof window === 'undefined' ||
      window.__LODY_ELECTRON__ !== true ||
      !machineSupportsProtocolCapability(machine, 'magpieImport') ||
      !machineSupportsProtocolCapability(machine, 'providerSetup')
    )
      throw new Error('Local machine is not ready for Magpie import');
    if (
      !targets.length ||
      new Set(targets).size !== targets.length ||
      targets.some((t) => !request.targets.includes(t))
    )
      throw new Error('Invalid Magpie selection');
    if (targets.includes('pi') && !machineSupportsProtocolCapability(machine, 'builtinPi'))
      throw new Error('This machine does not support Pi');
    if (
      targets.includes('sorbet') &&
      !machineSupportsProtocolCapability(machine, 'sorbetProviders', 5)
    )
      throw new Error('Update the local agent to import Magpie into Lody Agent');
    set(magpieImportRunningAtom, true);
    try {
      await importMagpieToMachine({
        machineId,
        request: { ...request, targets },
        control: async (operation) => {
          if (
            get(localMachineIdAtom) !== machineId ||
            get(activeWorkspaceRuntimeAtom) !== runtime ||
            get(pendingMagpieImportAtom)?.id !== request.id
          )
            throw new Error('Import context changed');
          return await runtime.requestMachineAgentConfig(machineId, operation);
        },
        newId: (target) => request.configIds[target],
        sorbetAuthModeSupported: machineSupportsProtocolCapability(machine, 'sorbetProviders', 5),
        ...(typeof runtime.requestLocalSorbetProviders === 'function'
          ? {
              sorbetProviders: async (sorbetRequest) => {
                if (
                  get(localMachineIdAtom) !== machineId ||
                  get(activeWorkspaceRuntimeAtom) !== runtime ||
                  get(pendingMagpieImportAtom)?.id !== request.id
                )
                  throw new Error('Import context changed');
                return await runtime.requestLocalSorbetProviders(machineId, sorbetRequest);
              },
            }
          : {}),
      });
      if (get(pendingMagpieImportAtom)?.id === request.id) set(pendingMagpieImportAtom, null);
    } finally {
      set(magpieImportRunningAtom, false);
    }
  }
);
