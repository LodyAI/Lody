import { useMemo, useSyncExternalStore } from 'react';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import {
  machineSupportsProtocolCapability,
  MACHINE_PROTOCOL_CAPABILITIES,
  type MachineAcpBinaryProgressMessage,
  type MachineViewMeta,
} from '@lody/shared';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { useMachineAcpBinaryProgress } from '@/hooks/use-machine-acp-binary-progress';
import type {
  BinaryStatus,
  MachineAcpBinaryActionArgs,
  MachineAcpBinaryStatusArgs,
} from '@/hooks/use-machine-acp-binary-actions';

export type BinaryActions = {
  onCheckBinaryStatus?: (args: MachineAcpBinaryStatusArgs) => Promise<BinaryStatus>;
  onInstallBinary?: (args: MachineAcpBinaryActionArgs) => Promise<void>;
};

function isInstallPhase(phase: string | undefined) {
  return (
    phase === 'downloading' ||
    phase === 'verifying' ||
    phase === 'extracting' ||
    phase === 'publishing'
  );
}

type Snapshot = {
  result?: BinaryStatus;
  phase?: 'installing' | 'rechecking' | 'check-failed';
  installError?: string;
};

const observations = new WeakMap<object, Map<string, ReturnType<typeof observeBinary>>>();

/** One status read and timer per workspace runtime, machine and harness, across rows and editors. */
function observeBinary(
  args: MachineAcpBinaryStatusArgs,
  check: NonNullable<BinaryActions['onCheckBinaryStatus']>
) {
  const listeners = new Set<() => void>();
  let snapshot: Snapshot = {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reading = false;
  function publish(next: Snapshot) {
    snapshot = next;
    for (const notify of listeners) notify();
  }
  async function read() {
    if (!listeners.size || reading || snapshot.phase === 'installing' || document.hidden) return;
    clearTimeout(timer);
    reading = true;
    const before = snapshot;
    try {
      const result = await check(args);
      if (!listeners.size || snapshot !== before) return;
      publish({ result, installError: before.installError });
      if (result.runtimeUpdate && !document.hidden && listeners.size) {
        timer = setTimeout(read, isInstallPhase(result.runtimeUpdate.phase) ? 1500 : 10000);
      }
    } catch {
      if (snapshot === before) publish({ ...before, phase: 'check-failed' });
    } finally {
      reading = false;
      if (snapshot.phase === 'rechecking') void read();
    }
  }
  function visibilityChanged() {
    if (document.hidden) clearTimeout(timer);
    else void read();
  }
  async function download(install: NonNullable<BinaryActions['onInstallBinary']>) {
    if (!listeners.size || snapshot.phase) return;
    clearTimeout(timer);
    publish({ result: snapshot.result, phase: 'installing' });
    let installError: string | undefined;
    try {
      await install({ machineId: args.machineId, agentType: args.agentType });
    } catch (error) {
      installError = error instanceof Error ? error.message : String(error);
    }
    // Even a timed-out RPC can leave a download running on the target machine.
    publish({ result: snapshot.result, phase: 'rechecking', installError });
    void read();
  }
  return {
    getSnapshot: () => snapshot,
    read,
    download,
    subscribe(notify: () => void) {
      listeners.add(notify);
      if (listeners.size === 1) {
        document.addEventListener('visibilitychange', visibilityChanged);
        void read();
      }
      return () => {
        listeners.delete(notify);
        if (listeners.size) return false;
        document.removeEventListener('visibilitychange', visibilityChanged);
        clearTimeout(timer);
        return true;
      };
    },
  };
}

const empty = () => undefined;
const disabled = () => empty;

/** Keep install activity separate from the version the machine can already launch. */
export function useAgentBinaryStatus({
  machine,
  agentType,
  enabled,
  managed,
  onCheckBinaryStatus,
  onInstallBinary,
}: BinaryActions & {
  machine?: MachineViewMeta;
  agentType: string;
  enabled: boolean;
  managed: boolean;
}) {
  const { t } = useTranslation();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const machineId = machine?.id;
  const includeRuntimeUpdate =
    managed &&
    machineSupportsProtocolCapability(machine, MACHINE_PROTOCOL_CAPABILITIES.managedRuntimeUpdates);
  const target = useMemo(() => {
    if (!enabled || !machineId || !onCheckBinaryStatus) return null;
    const owner = runtime ?? onCheckBinaryStatus;
    const key = JSON.stringify([machineId, agentType, includeRuntimeUpdate]);
    const current = () => observations.get(owner)?.get(key);
    return {
      current,
      getSnapshot: () => current()?.getSnapshot(),
      subscribe(notify: () => void) {
        const entries =
          observations.get(owner) ?? new Map<string, ReturnType<typeof observeBinary>>();
        const observer =
          entries.get(key) ??
          observeBinary(
            { machineId, agentType, ...(includeRuntimeUpdate && { includeRuntimeUpdate: true }) },
            onCheckBinaryStatus
          );
        observations.set(owner, entries);
        entries.set(key, observer);
        const unsubscribe = observer.subscribe(notify);
        return () => {
          if (unsubscribe()) entries.delete(key);
        };
      },
    };
  }, [enabled, machineId, agentType, includeRuntimeUpdate, onCheckBinaryStatus, runtime]);
  const snapshot = useSyncExternalStore(
    target?.subscribe ?? disabled,
    target?.getSnapshot ?? empty,
    empty
  );
  const live = useMachineAcpBinaryProgress(
    runtime,
    target ? (machineId ?? null) : null,
    target ? agentType : null
  );
  const { result, phase, installError } = snapshot ?? {};
  const checkFailed = phase === 'check-failed';
  const update = result?.runtimeUpdate;
  const state = includeRuntimeUpdate ? result : (live ?? result);
  const status = !target ? 'unknown' : (state?.status ?? (checkFailed ? 'error' : 'checking'));
  const installedVersion = managed && status === 'installed' ? state?.version : undefined;
  const targetVersion =
    update?.targetVersion ??
    (state?.status === 'not-installed' || isInstallPhase(state?.status)
      ? state?.version
      : undefined);
  let progress: Pick<MachineAcpBinaryProgressMessage, 'status' | 'percent'> | undefined;
  if (phase === 'rechecking') {
    progress = { status: 'checking' };
  } else if (
    live &&
    isInstallPhase(live.status) &&
    (!includeRuntimeUpdate || (targetVersion && live.version === targetVersion))
  ) {
    progress = live;
  } else if (phase === 'installing') {
    progress = { status: 'downloading' };
  } else if (update && isInstallPhase(update.phase)) {
    progress = { status: update.phase, percent: update.percent };
  }

  const canDownload =
    !checkFailed &&
    !progress &&
    (status === 'not-installed' || status === 'error' || (status === 'installed' && !!update));
  const failed =
    canDownload && (status === 'error' || update?.phase === 'failed' || installError !== undefined);

  // Both surfaces offer a status retry after an inconclusive read. Only a
  // confirmed missing runtime or pending update should start a download.
  let action: { label: string; onClick: () => void } | undefined;
  if (checkFailed) {
    action = { label: t('common.retry', 'Retry'), onClick: () => void target?.current()?.read() };
  } else if (target && onInstallBinary && canDownload) {
    let label: string;
    if (failed) label = t('settings.agent.dialog.binaryRetryDownload', 'Retry download');
    else if (!managed || !targetVersion)
      label = t('settings.agent.dialog.binaryDownload', 'Download agent');
    else if (installedVersion)
      label = t('settings.agent.dialog.runtimeUpdate', 'Update to {{version}}', {
        version: targetVersion,
      });
    else
      label = t('settings.agent.dialog.runtimeDownload', 'Download {{version}}', {
        version: targetVersion,
      });
    action = { label, onClick: () => void target.current()?.download(onInstallBinary) };
  }
  return {
    state,
    status,
    installedVersion,
    progress,
    targetVersion,
    checkFailed,
    failed,
    installError,
    action,
  } as const;
}
