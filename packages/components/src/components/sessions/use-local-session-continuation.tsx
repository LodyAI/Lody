import { useCallback, useEffect, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';
import { MACHINE_PROTOCOL_CAPABILITIES, machineSupportsProtocolCapability } from '@lody/shared';
import { getMachineMetaByIdAtomFamily } from '@/atoms/machines';
import { useDocumentVisible } from '@/hooks/use-document-visible';
import { getIpcServices } from '@/lib/electron-ipc-client';
import type { SessionContinuationView } from './session-continuation';
import type { SessionContinuationTweaksValue } from './session-continuation-tweaks';
import type { AutoDeliverOptions, AutomationSettings } from '@lody/shared/automations';
import { DEFAULT_AUTO_DELIVER_OPTIONS } from './session-auto-delivery';
import type { WorkspaceRuntime } from '@/atoms/runtime';
import type { MachineId, SessionId } from '@lody/shared';
import type { RemoteAutomationOperation } from '@lody/shared/automations';

type Target = {
  workspaceId: string;
  machineId: string;
  sessionId: string;
  remote?: { runtime: WorkspaceRuntime; requesterUserId: string };
};
type Wait = {
  id: string;
  reason?: string;
  state: string;
  nextCheckAt: number;
  expiresAt?: number;
  lastError?: string;
  continuation?: { state: string; reason?: string };
};

function toView(wait: Wait): SessionContinuationView {
  const phase = wait.state === 'checking' ? 'waiting' : wait.state;
  const state = wait.continuation?.state;
  const delivery =
    state === 'running'
      ? 'running'
      : state === 'settled'
        ? 'settled'
        : state === 'blocked'
          ? 'blocked'
          : state === 'queued'
            ? 'queued'
            : 'unknown';
  return {
    id: wait.id,
    reason: wait.reason ?? '',
    ...(wait.lastError ? { lastError: wait.lastError } : {}),
    phase:
      phase === 'matched' && state === 'failed'
        ? 'failed'
        : phase === 'matched' && (state === 'cancelled' || state === 'superseded')
          ? 'cancelled'
          : ['waiting', 'matched', 'failed', 'expired', 'cancelled'].includes(phase)
            ? (phase as SessionContinuationView['phase'])
            : 'unknown',
    nextCheckAt: wait.nextCheckAt,
    expiresAt: wait.expiresAt,
    ...(phase === 'matched' ? { continuation: delivery } : {}),
    ...(state === 'blocked' && wait.continuation?.reason === 'target_stopped'
      ? { block: 'stopped' as const }
      : {}),
  };
}

type Snapshot = {
  key: string;
  views: SessionContinuationView[];
  settings: AutomationSettings | null;
  listError: boolean;
  settingsUnavailable: boolean;
};
export function useLocalSessionContinuation(requestedTarget: Target | null, visible: boolean) {
  const { t } = useTranslation();
  const documentVisible = useDocumentVisible();
  const effectiveVisible = visible && documentVisible;
  const machine = useAtomValue(
    getMachineMetaByIdAtomFamily(requestedTarget?.machineId as MachineId | undefined)
  );
  const supported = machineSupportsProtocolCapability(
    machine,
    requestedTarget?.remote
      ? MACHINE_PROTOCOL_CAPABILITIES.remoteAutomationControl
      : MACHINE_PROTOCOL_CAPABILITIES.sessionAutomations
  );
  const target = supported ? requestedTarget : null;
  const key = target
    ? JSON.stringify([
        target.workspaceId,
        target.machineId,
        target.sessionId,
        target.remote?.requesterUserId ?? null,
      ])
    : '';
  const currentKey = useRef(key);
  currentKey.current = key;
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const inFlightRef = useRef(0);
  const sendQueueRef = useRef<Promise<void>>(Promise.resolve());
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  const workspaceId = target?.workspaceId;
  const machineId = target?.machineId;
  const sessionId = target?.sessionId;
  const remoteRuntime = target?.remote?.runtime;
  const requesterUserId = target?.remote?.requesterUserId;

  const execute = useCallback(
    async (command: RemoteAutomationOperation) => {
      if (!workspaceId || !machineId || !sessionId)
        throw new Error('Automation target unavailable');
      if (remoteRuntime && requesterUserId) {
        if (!remoteRuntime.requestSessionAutomationControl)
          throw new Error('Remote automation unavailable');
        return remoteRuntime.requestSessionAutomationControl(
          machineId as MachineId,
          sessionId as SessionId,
          requesterUserId,
          command
        );
      }
      const service = getIpcServices()?.sessionControl;
      if (!service) throw new Error('Local automation unavailable');
      return service.automation({ workspaceId, machineId, sessionId, command });
    },
    [workspaceId, machineId, sessionId, remoteRuntime, requesterUserId]
  );

  useEffect(() => {
    if (!workspaceId || !machineId || !sessionId) {
      setSnapshot(null);
      return undefined;
    }
    if (!effectiveVisible) return undefined;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settingsLoaded = false;
    // Fetch settings once per mount/focus/refresh (or retry after failure) rather than
    // on every active-wait poll tick, and stop background polling when no waits are active.
    const schedule = (delayMs: number, includeSettings: boolean) => {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => void read(includeSettings), delayMs);
    };
    const read = async (includeSettings: boolean) => {
      const fetchSettings = includeSettings || !settingsLoaded;
      const [waits, settings] = await Promise.allSettled([
        execute({ type: 'list' }),
        fetchSettings ? execute({ type: 'settings' }) : Promise.resolve(null),
      ]);
      if (!active) return;
      const list = waits.status === 'fulfilled' && waits.value.type === 'list' ? waits.value : null;
      const loadedSettings =
        fetchSettings &&
        settings.status === 'fulfilled' &&
        settings.value !== null &&
        settings.value.type === 'settings'
          ? settings.value.settings
          : null;
      if (loadedSettings) settingsLoaded = true;
      const settingsFailed = fetchSettings && !loadedSettings;
      setSnapshot((previous) => {
        const sameTarget = previous?.key === key ? previous : null;
        return {
          key,
          views: list ? list.waits.map(toView) : (sameTarget?.views ?? []),
          settings: loadedSettings ?? sameTarget?.settings ?? null,
          listError: !list,
          settingsUnavailable: fetchSettings
            ? !loadedSettings
            : (sameTarget?.settingsUnavailable ?? false),
        };
      });
      if (!list || settingsFailed) {
        schedule(15_000, settingsFailed || !settingsLoaded);
        return;
      }
      const activeWaits = list.waits.filter(
        (wait) => wait.state === 'waiting' || wait.state === 'checking'
      );
      if (activeWaits.length > 0) {
        const now = Date.now();
        const soonestMs = activeWaits.reduce(
          (min, wait) => Math.min(min, Math.max(0, wait.nextCheckAt - now)),
          60_000
        );
        // Poll every 30–60s only while active waits exist; remote sessions with
        // no active waits stop polling until refreshed or focused again.
        const pollDelayMs = Math.max(30_000, Math.min(60_000, soonestMs + 2_000));
        schedule(pollDelayMs, false);
      }
    };
    const onFocus = () => {
      if (active) void read(true);
    };
    window.addEventListener('focus', onFocus);
    void read(true);
    return () => {
      active = false;
      window.removeEventListener('focus', onFocus);
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [effectiveVisible, workspaceId, machineId, sessionId, key, revision, execute]);

  const current = target && snapshot?.key === key ? snapshot : null;
  const send = useCallback(
    (
      command: { type: 'cancel'; id: string } | { type: 'configure'; settings: AutomationSettings }
    ): Promise<boolean> => {
      if (!target) return Promise.resolve(false);
      const targetKey = key;
      inFlightRef.current += 1;
      setBusy(true);
      let resolveResult!: (ok: boolean) => void;
      const done = new Promise<boolean>((resolve) => {
        resolveResult = resolve;
      });
      const run = async () => {
        let ok = false;
        try {
          if (currentKey.current !== targetKey) return;
          const result = await execute(command);
          if (result.type !== (command.type === 'cancel' ? 'cancel' : 'settings')) {
            throw new Error('Invalid automation response');
          }
          ok = true;
          if (currentKey.current === targetKey && result.type === 'settings') {
            setSnapshot((previous) => {
              const sameTarget = previous?.key === targetKey ? previous : null;
              return {
                key: targetKey,
                views: sameTarget?.views ?? [],
                settings: result.settings,
                listError: sameTarget?.listError ?? false,
                settingsUnavailable: false,
              };
            });
          }
        } catch {
          if (currentKey.current === targetKey) {
            setSnapshot((previous) =>
              previous?.key === targetKey
                ? {
                    ...previous,
                    ...(command.type === 'cancel'
                      ? { listError: true }
                      : { settingsUnavailable: true }),
                  }
                : previous
            );
            toast.error(
              command.type === 'cancel'
                ? t(
                    'sessions.continuation.cancelUnknown',
                    'Could not confirm whether the wait was cancelled. Checking again…'
                  )
                : t(
                    'sessions.continuation.settingsUnknown',
                    'Could not confirm whether the setting was saved. Checking again…'
                  )
            );
          }
        } finally {
          inFlightRef.current = Math.max(0, inFlightRef.current - 1);
          if (inFlightRef.current === 0) setBusy(false);
          if (currentKey.current === targetKey && (!ok || command.type === 'cancel')) refresh();
          resolveResult(ok);
        }
      };
      sendQueueRef.current = sendQueueRef.current.then(run, run);
      return done;
    },
    [target, refresh, execute, t, key]
  );
  const value: SessionContinuationTweaksValue | null = current?.settings
    ? {
        recoverCapacity: current.settings.recoverCapacity === true,
        archiveAfterMerge: current.settings.archiveAfterMerge === true,
        compactWhenIdle: typeof current.settings.compactWhenIdle === 'object',
        autoDeliver: typeof current.settings.autoDeliver === 'object',
      }
    : null;
  const autoDeliverOptions =
    typeof current?.settings?.autoDeliver === 'object' ? current.settings.autoDeliver : null;
  /** Starts, retunes or (with `false`) stops Auto delivery; the Host keeps its progress. */
  const setAutoDeliver = useCallback(
    (setting: AutoDeliverOptions | false) =>
      send({ type: 'configure', settings: { autoDeliver: setting } }),
    [send]
  );
  const setTweak = useCallback(
    (name: keyof SessionContinuationTweaksValue, checked: boolean) => {
      const compact = current?.settings?.compactWhenIdle;
      const deliver = current?.settings?.autoDeliver;
      const setting =
        name === 'compactWhenIdle' && checked
          ? typeof compact === 'object'
            ? compact
            : { contextTokens: 300_000, cacheTtlMs: 600_000, leadTimeMs: 60_000 }
          : name === 'autoDeliver' && checked
            ? typeof deliver === 'object'
              ? deliver
              : DEFAULT_AUTO_DELIVER_OPTIONS
            : checked;
      return send({ type: 'configure', settings: { [name]: setting } });
    },
    [current, send]
  );
  return {
    supported: !!target,
    views: current?.views ?? [],
    value,
    recoveryEnabled: current?.settings ? current.settings.recoverCapacity === true : null,
    error: current?.listError ?? false,
    settingsUnavailable: current?.settingsUnavailable ?? false,
    busy,
    refresh,
    setTweak,
    autoDeliverOptions,
    setAutoDeliver,
    cancel: (id: string) => void send({ type: 'cancel', id }),
  };
}
