import { useMemo, useSyncExternalStore } from 'react';
import { useAtomValue } from 'jotai';
import type { TFunction } from 'i18next';
import {
  machineSupportsProtocolCapability,
  MACHINE_PROTOCOL_CAPABILITIES,
  type MachineAcpBinaryProgressMessage,
  type MachineAcpBinaryStatusResponse,
  type MachineId,
  type MachineViewMeta,
} from '@lody/shared';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { useMachineAcpBinaryProgress } from '@/hooks/use-machine-acp-binary-progress';

type BinaryStatus = Pick<
  MachineAcpBinaryStatusResponse,
  'status' | 'version' | 'runtimeUpdate' | 'current' | 'required' | 'command'
>;
export type BinaryActionArgs = { machineId: MachineId; agentType: string };
export type BinaryActions = {
  onCheckBinaryStatus?: (
    args: BinaryActionArgs & { includeRuntimeUpdate?: true }
  ) => Promise<BinaryStatus>;
  onInstallBinary?: (args: BinaryActionArgs) => Promise<void>;
};

export function binaryDownloadLabel(
  t: TFunction,
  failed: boolean,
  installedVersion?: string,
  version?: string
) {
  if (failed) return t('settings.agent.dialog.binaryRetryDownload', 'Retry download');
  if (!version) return t('settings.agent.dialog.binaryDownload', 'Download agent');
  return installedVersion
    ? t('settings.agent.dialog.runtimeUpdate', 'Update to {{version}}', { version })
    : t('settings.agent.dialog.runtimeDownload', 'Download {{version}}', { version });
}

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
  checkFailed?: boolean;
  installing?: boolean;
  rechecking?: boolean;
  installError?: string;
};

const observations = new WeakMap<object, Map<string, ReturnType<typeof observeBinary>>>();

/** One status read and timer per workspace runtime, machine and harness, across rows and editors. */
function observeBinary(
  args: BinaryActionArgs & { includeRuntimeUpdate?: true },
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
    if (!listeners.size || reading || snapshot.installing || document.hidden) return;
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
      if (snapshot === before) publish({ ...before, rechecking: false, checkFailed: true });
    } finally {
      reading = false;
      if (snapshot.rechecking) void read();
    }
  }
  function visibilityChanged() {
    if (document.hidden) clearTimeout(timer);
    else void read();
  }
  async function download(install: NonNullable<BinaryActions['onInstallBinary']>) {
    if (!listeners.size || snapshot.installing || snapshot.rechecking) return;
    clearTimeout(timer);
    publish({ result: snapshot.result, installing: true });
    let installError: string | undefined;
    try {
      await install({ machineId: args.machineId, agentType: args.agentType });
    } catch (error) {
      installError = error instanceof Error ? error.message : String(error);
    }
    // Even a timed-out RPC can leave a download running on the target machine.
    publish({ result: snapshot.result, rechecking: true, installError });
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
  const result = snapshot?.result;
  const update = result?.runtimeUpdate;
  const state = includeRuntimeUpdate ? result : (live ?? result);
  const targetVersion =
    update?.targetVersion ??
    (state?.status === 'not-installed' || isInstallPhase(state?.status)
      ? state?.version
      : undefined);
  let progress: Pick<MachineAcpBinaryProgressMessage, 'status' | 'percent'> | undefined;
  if (snapshot?.rechecking) {
    progress = { status: 'checking' };
  } else if (
    live &&
    isInstallPhase(live.status) &&
    (!includeRuntimeUpdate || (targetVersion && live.version === targetVersion))
  ) {
    progress = live;
  } else if (snapshot?.installing) {
    progress = { status: 'downloading' };
  } else if (update && isInstallPhase(update.phase)) {
    progress = { status: update.phase, percent: update.percent };
  }

  return {
    state,
    status: !target
      ? ('unknown' as const)
      : (state?.status ?? (snapshot?.checkFailed ? ('error' as const) : ('checking' as const))),
    progress,
    targetVersion,
    checkFailed: snapshot?.checkFailed,
    retryCheck: () => void target?.current()?.read(),
    failed:
      update?.phase === 'failed' ||
      (snapshot?.installError !== undefined && (result?.status === 'not-installed' || !!update)),
    installError: snapshot?.installError,
    download:
      target && onInstallBinary ? () => target.current()?.download(onInstallBinary) : undefined,
  };
}
