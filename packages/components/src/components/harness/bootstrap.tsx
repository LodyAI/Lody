import { createContext, useContext, useRef, useState, type ReactNode } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import {
  machineSupportsProviderSetupProtocol,
  type AgentConfigId,
  type ProviderSetupTask,
} from '@lody/shared';
import {
  getAllProviderSetupsAtom,
  cmdCreateProviderSetupAtom,
  cmdRetryProviderSetupAtom,
} from '@/atoms/agents';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { useHarnessMachine } from './sorbet';

type Bootstrap = {
  setup?: ProviderSetupTask;
  busy: boolean;
  failed: boolean;
  supported: boolean;
  selectedProvider: string | null;
  selectedMethod: string | null;
  consumeAuthentication: () => void;
  prepare: (providerId: string | null, method: string | null) => Promise<void>;
};
const preparations = new WeakMap<object, Map<string, Promise<boolean>>>();
const BootstrapContext = createContext<Bootstrap | null>(null);
export const useProviderBootstrap = () => useContext(BootstrapContext);
export function ProviderBootstrap({ children }: { children: ReactNode }) {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const { machineId } = useHarnessMachine();
  return (
    <ProviderBootstrapTarget key={`${runtime?.workspaceId}:${machineId}`}>
      {children}
    </ProviderBootstrapTarget>
  );
}
function ProviderBootstrapTarget({ children }: { children: ReactNode }) {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const { machine, machineId } = useHarnessMachine();
  const setups = useAtomValue(getAllProviderSetupsAtom);
  const create = useSetAtom(cmdCreateProviderSetupAtom);
  const retry = useSetAtom(cmdRetryProviderSetupAtom);
  const operation = useRef<Promise<boolean> | null>(null);
  const created = useRef(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [selectedMethod, setSelectedMethod] = useState<string | null>(null);
  const [selectedProvider, setSelectedProvider] = useState<string | null>(null);
  const setup = setups.find(
    (task) =>
      task.machineId === machineId &&
      task.config.cliType === 'builtin' &&
      task.config.agentType === 'sorbet'
  );
  const supported = !!runtime && !!machineId && machineSupportsProviderSetupProtocol(machine);
  const shared = runtime
    ? (preparations.get(runtime) ?? new Map<string, Promise<boolean>>())
    : null;
  if (runtime && shared) preparations.set(runtime, shared);
  if (setup && machineId) shared?.delete(machineId);
  const prepare = async (providerId: string | null, method: string | null) => {
    if (operation.current) {
      await operation.current;
      return;
    }
    const existing = machineId ? shared?.get(machineId) : undefined;
    if (existing) {
      setSelectedProvider(providerId);
      setSelectedMethod(method);
      setBusy(true);
      setFailed(false);
      operation.current = existing;
      try {
        setFailed(!(await existing));
      } finally {
        setBusy(false);
        operation.current = null;
      }
      return;
    }
    if (!setup && created.current) return;
    if (!supported || !machineId || (setup && setup.status !== 'failed')) return;
    setSelectedProvider(providerId);
    setSelectedMethod(method);
    setBusy(true);
    setFailed(false);
    const work = async () => {
      try {
        if (setup) await retry(setup.id);
        else {
          await create({
            id: crypto.randomUUID() as AgentConfigId,
            machineId,
            name: 'Lody Agent',
            description: undefined,
            cliType: 'builtin',
            agentType: 'sorbet',
            env: {},
          });
          created.current = true;
        }
        return true;
      } catch {
        shared?.delete(machineId);
        setFailed(true);
        return false;
      } finally {
        setBusy(false);
        operation.current = null;
      }
    };
    operation.current = work();
    shared?.set(machineId, operation.current);
    await operation.current;
  };
  return (
    <BootstrapContext.Provider
      value={{
        setup,
        busy,
        failed,
        supported,
        selectedProvider,
        selectedMethod,
        prepare,
        consumeAuthentication: () => setSelectedMethod(null),
      }}
    >
      {children}
    </BootstrapContext.Provider>
  );
}
