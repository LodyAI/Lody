import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue, useStore } from 'jotai';
import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';
import {
  getSessionRoomId,
  MACHINE_PROTOCOL_CAPABILITIES,
  machineSupportsProtocolCapability,
} from '@lody/shared';
import { sessionMetaCacheAtom } from '@/atoms/doc-meta';
import { getMachineMetaByIdAtomFamily } from '@/atoms/machines';
import { useDocumentVisible } from '@/hooks/use-document-visible';
import { getIpcServices } from '@/lib/electron-ipc-client';
import {
  getCanonicalWorkspaceTransportProvider,
  isCanonicalUnsupportedError,
} from '../../providers/canonical-app-server-registry';
import type { SessionContinuationView } from './session-continuation';
import type { SessionContinuationTweaksValue } from './session-continuation-tweaks';
import {
  matchCompactWhenIdleSettings,
  type AutoDeliverOptions,
  type AutomationSettings,
  type AutomationSettingsSnapshot,
  type CompactWhenIdleDetection,
  type CompactWhenIdleOptions,
} from '@lody/shared/automations';
import { DEFAULT_AUTO_DELIVER_OPTIONS } from './session-auto-delivery';
import type { MachineId, SessionId } from '@lody/shared';
import type { RemoteAutomationOperation } from '@lody/shared/automations';
import type { SessionContinuationTarget as Target } from './session-continuation-target';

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
  settings: AutomationSettingsSnapshot | null;
  listError: boolean;
  settingsUnavailable: boolean;
};
/** A setting the user already changed that the owning Host has not confirmed yet. */
type PendingSettings = { key: string; settings: AutomationSettings };
export function useLocalSessionContinuation(
  requestedTarget: Target | null,
  visible: boolean,
  /** Names the conversation in a failure that may arrive after the user moved on. */
  sessionTitle?: string
) {
  const { t } = useTranslation();
  const store = useStore();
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
  const [pendingSettings, setPendingSettings] = useState<readonly PendingSettings[]>([]);
  // One queue per Session: an unreachable machine must not hold up another Session's change.
  const sendQueuesRef = useRef(new Map<string, Promise<void>>());
  const confirmedConfiguresRef = useRef(0);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  const workspaceId = target?.workspaceId;
  const machineId = target?.machineId;
  const sessionId = target?.sessionId;
  const remoteRuntime = target?.remote?.runtime;
  const requesterUserId = target?.remote?.requesterUserId;

  const execute = useCallback(
    async (command: Exclude<RemoteAutomationOperation, { type: 'interactions' }>) => {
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
      const sessionMeta = store.get(sessionMetaCacheAtom)[getSessionRoomId(sessionId as SessionId)];
      const commandTransport =
        sessionMeta?.historyBackend === 'roost'
          ? getCanonicalWorkspaceTransportProvider()?.createWorkspaceCommandTransport?.(workspaceId)
          : null;
      if (command.type === 'cancel' && commandTransport?.cancelAutomation) {
        try {
          await commandTransport.cancelAutomation({ waitId: command.id, sessionId });
          return { type: 'cancel' as const };
        } catch (error) {
          if (!isCanonicalUnsupportedError(error)) {
            throw error;
          }
        }
      } else if (command.type === 'configure' && commandTransport?.configureAutomation) {
        const entries = Object.entries(command.settings);
        const [only] = entries;
        if (
          entries.length === 1 &&
          only &&
          (only[0] === 'recoverCapacity' || only[0] === 'archiveAfterMerge') &&
          typeof only[1] === 'boolean'
        ) {
          const [optionKey, optionValue] = only;
          try {
            await commandTransport.configureAutomation({
              sessionId,
              optionKey,
              value: optionValue,
            });
            return {
              type: 'settingsPatch' as const,
              settings: { [optionKey]: optionValue } as AutomationSettings,
            };
          } catch (error) {
            if (!isCanonicalUnsupportedError(error)) {
              throw error;
            }
          }
        }
      }
      const service = getIpcServices()?.sessionControl;
      if (!service) throw new Error('Local automation unavailable');
      return service.automation({ workspaceId, machineId, sessionId, command });
    },
    [workspaceId, machineId, sessionId, remoteRuntime, requesterUserId, store]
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
      const confirmedAtStart = confirmedConfiguresRef.current;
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
      // This read may predate a change the Host has confirmed since; keep the confirmed one.
      const superseded = confirmedAtStart !== confirmedConfiguresRef.current;
      setSnapshot((previous) => {
        const sameTarget = previous?.key === key ? previous : null;
        return {
          key,
          views: list ? list.waits.map(toView) : (sameTarget?.views ?? []),
          settings: superseded
            ? (sameTarget?.settings ?? loadedSettings)
            : (loadedSettings ?? sameTarget?.settings ?? null),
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
  const settings = useMemo(
    () =>
      current?.settings
        ? pendingSettings.reduce<AutomationSettingsSnapshot>(
            (merged, pending) =>
              pending.key === key ? { ...merged, ...pending.settings } : merged,
            current.settings
          )
        : null,
    [current?.settings, pendingSettings, key]
  );
  const send = useCallback(
    (
      command: { type: 'cancel'; id: string } | { type: 'configure'; settings: AutomationSettings }
    ): Promise<boolean> => {
      if (!target) return Promise.resolve(false);
      const targetKey = key;
      // Shown at once; dropping it on settle leaves the confirmed value, or rolls back.
      const pending: PendingSettings | null =
        command.type === 'configure' ? { key: targetKey, settings: command.settings } : null;
      if (pending) setPendingSettings((entries) => [...entries, pending]);
      let resolveResult!: (ok: boolean) => void;
      const done = new Promise<boolean>((resolve) => {
        resolveResult = resolve;
      });
      const run = async () => {
        let ok = false;
        try {
          const result = await execute(command);
          const expectedSettings = result.type === 'settings' || result.type === 'settingsPatch';
          if (command.type === 'cancel' ? result.type !== 'cancel' : !expectedSettings) {
            throw new Error('Invalid automation response');
          }
          ok = true;
          if (command.type === 'configure' && currentKey.current === targetKey) {
            confirmedConfiguresRef.current += 1;
          }
          if (currentKey.current === targetKey && expectedSettings) {
            setSnapshot((previous) => {
              const sameTarget = previous?.key === targetKey ? previous : null;
              const nextSettings: AutomationSettingsSnapshot =
                result.type === 'settingsPatch'
                  ? { ...(sameTarget?.settings ?? {}), ...result.settings }
                  : result.settings;
              return {
                key: targetKey,
                views: sameTarget?.views ?? [],
                settings: nextSettings,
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
          }
          toast.error(
            command.type === 'cancel'
              ? t(
                  'sessions.continuation.cancelUnknown',
                  'Could not confirm whether the wait was cancelled. Checking again…'
                )
              : t(
                  'sessions.continuation.settingsUnknown',
                  'Could not confirm whether the setting was saved. Checking again…'
                ),
            ...(sessionTitle ? [{ description: sessionTitle }] : [])
          );
        } finally {
          if (pending) setPendingSettings((entries) => entries.filter((e) => e !== pending));
          if (currentKey.current === targetKey && (!ok || command.type === 'cancel')) refresh();
          resolveResult(ok);
        }
      };
      const queues = sendQueuesRef.current;
      const tail = (queues.get(targetKey) ?? Promise.resolve()).then(run, run).then(() => {
        if (queues.get(targetKey) === tail) queues.delete(targetKey);
      });
      queues.set(targetKey, tail);
      return done;
    },
    [target, refresh, execute, t, key, sessionTitle]
  );
  const value: SessionContinuationTweaksValue | null = settings
    ? {
        recoverCapacity: settings.recoverCapacity === true,
        archiveAfterMerge: settings.archiveAfterMerge === true,
        compactWhenIdle: typeof settings.compactWhenIdle === 'object',
        autoDeliver: typeof settings.autoDeliver === 'object',
      }
    : null;
  const autoDeliverOptions =
    typeof settings?.autoDeliver === 'object' ? settings.autoDeliver : null;
  const compactWhenIdleOptions: CompactWhenIdleOptions | null =
    typeof settings?.compactWhenIdle === 'object' ? settings.compactWhenIdle : null;
  const compactDetection: CompactWhenIdleDetection | null =
    settings?.compactWhenIdleDetection ?? null;
  /** Starts, retunes or (with `false`) stops Auto delivery; the Host keeps its progress. */
  const setAutoDeliver = useCallback(
    (setting: AutoDeliverOptions | false) =>
      send({ type: 'configure', settings: { autoDeliver: setting } }),
    [send]
  );
  const setTweak = useCallback(
    (name: keyof SessionContinuationTweaksValue, checked: boolean) => {
      const compact = settings?.compactWhenIdle;
      const deliver = settings?.autoDeliver;
      const setting =
        name === 'compactWhenIdle' && checked
          ? typeof compact === 'object'
            ? compact
            : matchCompactWhenIdleSettings(settings?.compactWhenIdleDetection)
          : name === 'autoDeliver' && checked
            ? typeof deliver === 'object'
              ? deliver
              : DEFAULT_AUTO_DELIVER_OPTIONS
            : checked;
      return send({ type: 'configure', settings: { [name]: setting } });
    },
    [settings, send]
  );
  return {
    supported: !!target,
    views: current?.views ?? [],
    value,
    recoveryEnabled: settings ? settings.recoverCapacity === true : null,
    error: current?.listError ?? false,
    settingsUnavailable: current?.settingsUnavailable ?? false,
    refresh,
    setTweak,
    compactWhenIdleOptions,
    compactDetection,
    autoDeliverOptions,
    setAutoDeliver,
    cancel: (id: string) => void send({ type: 'cancel', id }),
  };
}
