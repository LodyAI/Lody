import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useAtomValue, useSetAtom } from 'jotai';
import {
  machineSupportsProviderSetupProtocol,
  type AgentConfigId,
  type ProviderSetupTask,
} from '@lody/shared';
import {
  getAllAgentConfigAtom,
  getAllProviderSetupsAtom,
  cmdCreateProviderSetupAtom,
  cmdRetryProviderSetupAtom,
  deleteProviderSetupAtom,
} from '@/atoms/agents';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { useHarnessMachine } from './sorbet';

type PreparationOutcome = { ok: true } | { ok: false; error: string };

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
type BootstrapSelection = {
  providerId: string | null;
  methodId: string | null;
};

const preparations = new WeakMap<object, Map<string, Promise<PreparationOutcome>>>();
const storedSelections = new Map<string, BootstrapSelection>();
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
  const configs = useAtomValue(getAllAgentConfigAtom);
  const setups = useAtomValue(getAllProviderSetupsAtom);
  const create = useSetAtom(cmdCreateProviderSetupAtom);
  const retry = useSetAtom(cmdRetryProviderSetupAtom);
  const remove = useSetAtom(deleteProviderSetupAtom);
  const operation = useRef<Promise<PreparationOutcome> | null>(null);
  // The setup this mount created. Only deduplicates a second create before
  // the row (or published config) is visible; once a created config has been
  // published and later removed, `createdId` clears so clicking Sign in can
  // recreate setup without remounting.
  const createdId = useRef<string | null>(null);
  const sawPublishedCreatedConfig = useRef(false);
  const setup = setups.find(
    (task) =>
      task.machineId === machineId &&
      task.config.cliType === 'builtin' &&
      task.config.agentType === 'sorbet'
  );
  const shared = runtime
    ? (preparations.get(runtime) ?? new Map<string, Promise<PreparationOutcome>>())
    : null;
  if (runtime && shared) preparations.set(runtime, shared);
  const selectionScopeKey = runtime && machineId ? `${runtime.workspaceId}:${machineId}` : null;
  const hasActiveBootstrap = Boolean(setup || (machineId && shared?.has(machineId)));
  const initialSelection =
    selectionScopeKey && hasActiveBootstrap ? storedSelections.get(selectionScopeKey) : undefined;
  if (selectionScopeKey && !hasActiveBootstrap) {
    storedSelections.delete(selectionScopeKey);
  }
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedMethod, setSelectedMethod] = useState<string | null>(
    () => initialSelection?.methodId ?? null
  );
  const [selectedProvider, setSelectedProvider] = useState<string | null>(
    () => initialSelection?.providerId ?? null
  );
  const writeSelection = (providerId: string | null, methodId: string | null) => {
    setSelectedProvider(providerId);
    setSelectedMethod(methodId);
    if (!selectionScopeKey) return;
    if (providerId === null && methodId === null) {
      storedSelections.delete(selectionScopeKey);
    } else {
      storedSelections.set(selectionScopeKey, { providerId, methodId });
    }
  };
  const hasPublishedConfig = configs.some(
    (config) =>
      config.machineId === machineId &&
      config.cliType === 'builtin' &&
      config.agentType === 'sorbet'
  );
  useEffect(() => {
    if (hasPublishedConfig && createdId.current) {
      sawPublishedCreatedConfig.current = true;
    } else if (!hasPublishedConfig && sawPublishedCreatedConfig.current) {
      sawPublishedCreatedConfig.current = false;
      createdId.current = null;
    }
  }, [hasPublishedConfig]);
  const supported = !!runtime && !!machineId && machineSupportsProviderSetupProtocol(machine);
  if (setup && machineId) shared?.delete(machineId);
  const prepare = async (providerId: string | null, method: string | null) => {
    // Record intent first, unconditionally: a click while setup is running,
    // already prepared this mount, or in flight from another mount only
    // retargets where authentication auto-starts at awaiting-auth.
    writeSelection(providerId, method);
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
        const outcome = await existing;
        setFailed(!outcome.ok);
        if (!outcome.ok) setError(outcome.error);
      } catch (caught) {
        setFailed(true);
        setError(
          caught instanceof Error
            ? caught.message
            : t('harness.bootstrap.actionFailed', 'Could not complete setup action.')
        );
      } finally {
        setBusy(false);
        operation.current = null;
      }
      return;
    }
    // Already created in this mount and either awaiting row visibility or still
    // published: the selection above is the effect; the published config's
    // sign-in panel renders from the Sorbet target, not from a new setup row.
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
    const work = async (): Promise<PreparationOutcome> => {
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
          sawPublishedCreatedConfig.current = false;
        }
        return { ok: true };
      } catch (caught) {
        shared?.delete(machineId);
        const message =
          caught instanceof Error
            ? caught.message
            : t('harness.bootstrap.actionFailed', 'Could not complete setup action.');
        setFailed(true);
        setError(message);
        return { ok: false, error: message };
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
      writeSelection(null, null);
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
    sawPublishedCreatedConfig.current = false;
    if (machineId) shared?.delete(machineId);
    writeSelection(null, null);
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
        consumeAuthentication: () => writeSelection(selectedProvider, null),
      }}
    >
      {children}
    </BootstrapContext.Provider>
  );
}
