import { createContext, useContext, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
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
  deleteProviderSetupAtom,
} from '@/atoms/agents';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { useHarnessMachine } from './sorbet';

type Bootstrap = {
  setup?: ProviderSetupTask;
  busy: boolean;
  failed: boolean;
  /** The local prepare/retry rejection, kept so the notice shows what actually failed instead of swallowing it into a generic line. */
  error: string | null;
  supported: boolean;
  selectedProvider: string | null;
  selectedMethod: string | null;
  consumeAuthentication: () => void;
  prepare: (providerId: string | null, method: string | null) => Promise<void>;
  /** Deletes this machine's setup row (with its cancellation intent), so a durable failed/active setup can be cleared from this page. */
  removeSetup: () => Promise<void>;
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
  const { t } = useTranslation();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const { machine, machineId } = useHarnessMachine();
  const setups = useAtomValue(getAllProviderSetupsAtom);
  const create = useSetAtom(cmdCreateProviderSetupAtom);
  const retry = useSetAtom(cmdRetryProviderSetupAtom);
  const remove = useSetAtom(deleteProviderSetupAtom);
  const operation = useRef<Promise<boolean> | null>(null);
  // The setup this mount created. Only deduplicates a second create before
  // the row (or published config) is visible; a click after that is never a
  // no-op because `prepare` records the selection before consulting it.
  const createdId = useRef<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [error, setError] = useState<string | null>(null);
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
    // Record intent first, unconditionally: a click while setup is running,
    // already prepared this mount, or in flight from another mount only
    // retargets where authentication auto-starts at awaiting-auth.
    setSelectedProvider(providerId);
    setSelectedMethod(method);
    setFailed(false);
    setError(null);
    if (operation.current) {
      await operation.current.catch(() => undefined);
      return;
    }
    const existing = machineId ? shared?.get(machineId) : undefined;
    if (existing) {
      setBusy(true);
      operation.current = existing;
      try {
        setFailed(!(await existing));
      } catch {
        setFailed(true);
      } finally {
        setBusy(false);
        operation.current = null;
      }
      return;
    }
    // Already created in this mount and since published out of the setup
    // list: the selection above is the effect; the published config's sign-in
    // panel renders from the Sorbet target, not from a new setup row.
    if (!setup && createdId.current) return;
    if (!supported || !machineId) {
      setFailed(true);
      setError(
        t(
          'settings.agent.setup.unsupportedTarget',
          'Update Lody on the target machine to finish this provider setup.'
        )
      );
      return;
    }
    // A setup is already running on this machine; the click retargeted it.
    if (setup && setup.status !== 'failed') return;
    setBusy(true);
    const work = async () => {
      try {
        if (setup) await retry(setup.id);
        else {
          const id = crypto.randomUUID() as AgentConfigId;
          await create({
            id,
            machineId,
            name: 'Lody Agent',
            description: undefined,
            cliType: 'builtin',
            agentType: 'sorbet',
            env: {},
          });
          createdId.current = id;
        }
        return true;
      } catch (caught) {
        shared?.delete(machineId);
        setFailed(true);
        setError(
          caught instanceof Error
            ? caught.message
            : t('harness.bootstrap.actionFailed', 'Could not complete setup action.')
        );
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
  const removeSetup = async () => {
    setFailed(false);
    setError(null);
    if (!setup) {
      setSelectedProvider(null);
      setSelectedMethod(null);
      return;
    }
    try {
      await remove(setup.id);
    } catch (caught) {
      setFailed(true);
      setError(
        caught instanceof Error
          ? caught.message
          : t('harness.bootstrap.removeFailed', 'Could not remove setup.')
      );
      return;
    }
    createdId.current = null;
    if (machineId) shared?.delete(machineId);
    setSelectedProvider(null);
    setSelectedMethod(null);
  };
  return (
    <BootstrapContext.Provider
      value={{
        setup,
        busy,
        failed,
        error,
        supported,
        selectedProvider,
        selectedMethod,
        prepare,
        removeSetup,
        consumeAuthentication: () => setSelectedMethod(null),
      }}
    >
      {children}
    </BootstrapContext.Provider>
  );
}
