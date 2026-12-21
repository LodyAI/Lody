import { notifyE2eeLedgerChanged } from '../../../providers/e2ee-runtime-notifications';
import { useEffect, useRef, useState } from 'react';
import { atom, useAtom, useAtomValue, useSetAtom } from 'jotai';
import { usePlatformSession, usePlatform } from '@lody/platform/react';
import type { E2eeManagementState, E2eeWorkspaceRuntime } from '@lody/platform';
import { useTranslation } from 'react-i18next';
import { Settings } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import type { E2eeDeviceProfile, E2eeWorkspaceMemberProfiles } from '@lody/cloud-api';
import { collectE2eeDeviceProfile, currentE2eeDeviceLabel } from '@/lib/e2ee-device-profile';
import { LODY_APP_INFO_UPDATED_EVENT } from '@/lib/native-app-info';
import { recordClientError } from '@/lib/client-log';
import { workspaceContentModeAtom } from '@/atoms/workspace-content-mode';
const refreshAtom = atom(0);
const snapshotAtom = atom<{ key: string; data?: E2eeManagementState; error?: unknown } | undefined>(
  undefined
);
const styles = stylex.create({
  icon: { position: 'relative', display: 'inline-flex', width: '100%', height: '100%' },
  dot: {
    position: 'absolute',
    width: 6,
    height: 6,
    borderRadius: '50%',
    top: 0,
    right: 0,
    backgroundColor: colors.destructive,
  },
});

/** Poll only native verified facts, scoped to the routed encrypted workspace/account. */
export function useSecurityState() {
  const mode = useAtomValue(workspaceContentModeAtom);
  const session = usePlatformSession();
  const port = usePlatform().e2eeWorkspaces;
  const native = port?.runtime;
  const revision = useAtomValue(refreshAtom),
    bump = useSetAtom(refreshAtom);
  const handledRevisionRef = useRef(revision);
  const loadRef = useRef<((forceRefresh?: boolean) => Promise<void>) | undefined>(undefined);
  const encrypted =
    !!mode?.descriptor &&
    'contentMode' in mode.descriptor &&
    mode.descriptor.contentMode === 'e2ee';
  const matchesAccount =
    session.status === 'authenticated'
      ? session.user.id === mode?.accountId
      : session.status !== 'unauthenticated' || session.uncertain;
  const workspaceId = encrypted && matchesAccount ? mode!.workspaceId : null;
  const key = JSON.stringify([mode?.accountId, workspaceId]);
  const [snapshot, setSnapshot] = useAtom(snapshotAtom);
  useEffect(() => {
    if (!encrypted || !matchesAccount) setSnapshot(undefined);
  }, [encrypted, matchesAccount, setSnapshot]);
  useEffect(() => {
    const accountId = mode?.accountId;
    if (!workspaceId || !accountId || !native?.managementState) {
      loadRef.current = undefined;
      return undefined;
    }
    let active = true,
      inFlight: Promise<void> | undefined,
      queued = false,
      queuedForceRefresh = false;
    const load = (forceRefresh = false): Promise<void> => {
      if (inFlight) {
        queued = true;
        queuedForceRefresh = queuedForceRefresh || forceRefresh;
        return inFlight;
      }
      const runLoad = (async () => {
        let nextForceRefresh = forceRefresh;
        try {
          do {
            queued = false;
            const shouldRefresh = nextForceRefresh;
            nextForceRefresh = false;
            // Offline refresh cannot erase verified local facts or pause the workspace.
            let refreshError: unknown;
            if (shouldRefresh) {
              try {
                await native.refresh(workspaceId, { keyMode: 'none' });
              } catch (cause) {
                refreshError = cause ?? 'e2ee_management_retry';
              }
            }
            if (!active) return;
            try {
              const data = await native.managementState!(workspaceId);
              if (active) setSnapshot({ key, data, error: refreshError });
              if (shouldRefresh && refreshError === undefined && active)
                notifyE2eeLedgerChanged(accountId, workspaceId);
            } catch (cause) {
              if (active)
                setSnapshot((previous) => ({
                  key,
                  data: previous?.key === key ? previous.data : undefined,
                  error: refreshError ?? cause ?? 'e2ee_management_retry',
                }));
            }
            if (queued) {
              nextForceRefresh = queuedForceRefresh;
              queuedForceRefresh = false;
            }
          } while (queued && active);
        } finally {
          inFlight = undefined;
        }
      })();
      inFlight = runLoad;
      return runLoad;
    };
    loadRef.current = load;
    void load(true);
    const timer = setInterval(() => {
      void load(true);
    }, 15_000);
    return () => {
      active = false;
      if (loadRef.current === load) loadRef.current = undefined;
      clearInterval(timer);
    };
  }, [key, mode?.accountId, workspaceId, native]);
  useEffect(() => {
    if (revision === handledRevisionRef.current) return;
    handledRevisionRef.current = revision;
    void loadRef.current?.(false);
  }, [revision]);
  const matchesSnapshot = encrypted && snapshot?.key === key;
  const state = {
    data: matchesSnapshot ? snapshot.data : undefined,
    error: matchesSnapshot ? snapshot.error : undefined,
    refetch: async () => {
      bump((n) => {
        const next = n + 1;
        handledRevisionRef.current = next;
        return next;
      });
      await loadRef.current?.(false);
    },
  };
  const directory = useDeviceDirectory(port, session, workspaceId, mode?.accountId, state.data);
  return {
    state,
    directory,
    workspaceId,
    accountId: mode?.accountId,
    native,
    encrypted,
  };
}

export function E2eeSettingsIcon() {
  const { state, encrypted, native, workspaceId, accountId } = useSecurityState();
  const admissionAttention = useMemberJoinAttention(
    native,
    workspaceId,
    accountId,
    !!state.data?.mayRotate
  );
  const attention = !!(
    encrypted &&
    ((state.data?.mayRotate && (state.data.rotationRequired || state.data.updatePending)) ||
      admissionAttention)
  );
  return <E2eeSettingsGlyph attention={attention} />;
}

/** True while a link or email join request waits for this manager; woken by push hints with 15 s fallback. */
export function useMemberJoinAttention(
  native: E2eeWorkspaceRuntime | undefined,
  workspaceId: string | null,
  accountId: string | null | undefined,
  mayManage: boolean
) {
  const key = JSON.stringify([accountId, workspaceId]);
  const [snapshot, setSnapshot] = useState<{ key: string; attention: boolean }>();
  useEffect(() => {
    if (!workspaceId || !accountId || !mayManage || !native?.memberJoinRequests) return undefined;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight = false;
    let queued = false;
    const schedule = () => {
      clearTimeout(timer);
      if (active) timer = setTimeout(() => void load(), 15_000);
    };
    const load = async () => {
      if (!active) return;
      if (inFlight) {
        queued = true;
        return;
      }
      inFlight = true;
      clearTimeout(timer);
      try {
        do {
          queued = false;
          try {
            const requests = await native.memberJoinRequests!(workspaceId);
            if (active)
              setSnapshot({
                key,
                attention: requests.items.some(
                  (request) =>
                    (request.source === 'link' || request.source === 'email') &&
                    ['pending', 'admitting'].includes(request.state)
                ),
              });
          } catch {
            // An unavailable invitation queue does not hide key-update attention or pause work.
          }
        } while (queued && active);
      } finally {
        inFlight = false;
        schedule();
      }
    };
    const unsubscribe = native.subscribePendingMemberRequests?.(workspaceId, () => {
      if (active) void load();
    });
    void load();
    return () => {
      active = false;
      clearTimeout(timer);
      unsubscribe?.();
    };
  }, [native, workspaceId, accountId, mayManage, key]);
  return mayManage && snapshot?.key === key && snapshot.attention;
}
export function E2eeSettingsGlyph({ attention }: { attention: boolean }) {
  const { t } = useTranslation();
  return (
    <span {...stylex.props(styles.icon)}>
      <Settings width="100%" height="100%" strokeWidth={1.5} />
      {attention && (
        <span
          role="status"
          aria-label={t('e2ee.security.attention')}
          {...stylex.props(styles.dot)}
        />
      )}
    </span>
  );
}

/** This host's own display profile; native shells may finish collecting it after mount. */
export function useLocalDeviceProfile(): E2eeDeviceProfile {
  const [profile, setProfile] = useState(collectE2eeDeviceProfile);
  useEffect(() => {
    const update = () => setProfile(collectE2eeDeviceProfile());
    window.addEventListener(LODY_APP_INFO_UPDATED_EVENT, update);
    return () => window.removeEventListener(LODY_APP_INFO_UPDATED_EVENT, update);
  }, []);
  return profile;
}

/** This device's own note text, from this host alone. */
export function useLocalDeviceLabel(): string | undefined {
  const [label, setLabel] = useState(currentE2eeDeviceLabel);
  useEffect(() => {
    const update = () => setLabel(currentE2eeDeviceLabel());
    window.addEventListener(LODY_APP_INFO_UPDATED_EVENT, update);
    return () => window.removeEventListener(LODY_APP_INFO_UPDATED_EVENT, update);
  }, []);
  return label;
}

// A server without the display-profile mutation refuses every report identically.
const unsupportedReport = (error: unknown) =>
  /Could not find public function/i.test(error instanceof Error ? error.message : String(error));

/** Optional display reads never delay or erase management/ledger facts. */
export function useDeviceDirectory(
  port: ReturnType<typeof usePlatform>['e2eeWorkspaces'],
  session: ReturnType<typeof usePlatformSession>,
  workspaceId: string | null,
  accountId: string | null | undefined,
  state: E2eeManagementState | undefined
) {
  const localProfile = useLocalDeviceProfile();
  const scope = JSON.stringify([accountId, workspaceId]);
  const [directory, setDirectory] = useState<{
    scope: string;
    value: E2eeWorkspaceMemberProfiles;
  }>();
  const reported = useRef<string | undefined>(undefined);
  const logged = useRef<string | undefined>(undefined);
  const authenticated = session.status === 'authenticated' && session.user.id === accountId;
  useEffect(() => {
    reported.current = undefined;
    setDirectory(undefined);
  }, [scope, authenticated, port]);
  useEffect(() => {
    let active = true;
    if (!authenticated || !workspaceId || !state) return;
    const self = state.devices.find((device) => device.self && device.kind === 'personal');
    const load = async () => {
      if (self && port?.reportDeviceProfile) {
        const profile = localProfile;
        const fingerprint = JSON.stringify([scope, self.key, profile]);
        if (reported.current !== fingerprint) {
          try {
            await port.reportDeviceProfile({ workspaceId, signingPublicKey: self.key, profile });
            if (!active) return;
            reported.current = fingerprint;
            return true;
          } catch (error) {
            // Old servers and offline clients keep all management controls. A server
            // without the mutation is not retried until the profile or scope changes;
            // other failures retry on the next verified refresh. Log each cause once.
            const unsupported = unsupportedReport(error);
            if (unsupported) reported.current = fingerprint;
            if (logged.current !== `${fingerprint}:${unsupported}`) {
              logged.current = `${fingerprint}:${unsupported}`;
              recordClientError(
                'e2ee/device_profile_report_failed',
                error,
                { unsupported },
                'warn'
              );
            }
          }
        }
      }
    };
    let readRevision = 0;
    const read = () => {
      const revision = ++readRevision;
      if (!port?.memberProfiles) return;
      void port.memberProfiles({ workspaceId }).then(
        (value) => {
          if (active && revision === readRevision && value.workspaceId === workspaceId)
            setDirectory({ scope, value });
        },
        () => {
          /* Optional labels never gate ledger availability. */
        }
      );
    };
    // Read independently: even an unresponsive profile update cannot hide labels.
    read();
    void load().then((changed) => {
      if (active && changed) read();
    });
    return () => {
      active = false;
    };
  }, [scope, authenticated, workspaceId, port, state, localProfile]);
  return authenticated && directory?.scope === scope ? directory.value : undefined;
}
