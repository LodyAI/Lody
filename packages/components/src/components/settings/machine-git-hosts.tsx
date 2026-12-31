import { useQuery } from '@tanstack/react-query';
import { useConfirmedForm } from '@/hooks/use-confirmed-form';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import {
  CheckCircle2,
  Ellipsis,
  ExternalLink,
  PlugZap,
  Plus,
  RefreshCw,
  ShieldAlert,
  Trash2,
  XCircle,
} from 'lucide-react';
import {
  machineSupportsGitHostControl,
  remoteRepoKey,
  normalizeUserGitHostUrl,
  type DiscoveredGitHostCandidate,
  type GitHostAuthMode,
  type GitHostConnectionTestResult,
  type GitHostUpsertInput,
  type MachineGitHostControlOperation,
  type MachineGitHostControlResult,
  type MachineGitHostSummary,
  type MachineId,
  type MachineViewMeta,
} from '@lody/shared';
import { Button } from '@lody/ui/button';
import { Checkbox } from '@lody/ui/checkbox';
import { Popover } from '@lody/ui/popover';
import { Switch } from '@lody/ui/switch';
import { settingsSelectedMachineIdAtom, settingsSelectedProjectKeyAtom } from '@/atoms';
import { Input } from '@lody/ui/input';
import { Select } from '@lody/ui/select';
import { Spinner } from '@lody/ui/spinner';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text as uiText } from '@lody/ui/tokens/scales.stylex';
import { Dialog } from '@/ui/dialog';
import { localMachineIdAtom } from '@/atoms/local-probe';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import {
  invalidateGitLabMachineCache,
  useGitLabMachineRepos,
  useGitLabProjects,
  useSelectedGitLabProjects,
} from '@/hooks/use-gitlab-machine-repos';
import { useMachineOnlineStatus, useOnlineMachineIds } from '@/hooks/use-machine-online-status';
import { usePrepareCloudMachineForRequest } from '@/hooks/use-ensure-cloud-machine-awake';
import { useVisibleMachineMetas } from '@/hooks/use-visible-machine-metas';
import { GitLabIcon } from '@/lib/git-host-presentation';
import { toast } from '@/lib/toast';
import { withoutEncryptedSharedMachines } from '@/lib/visible-machine-index';
import { useLodyQueryClient } from '@/lib/query-client';
import {
  gitHostsDiscoverQueryOptions,
  gitHostsQueryOptions,
  settingsMachineRpcKeys,
  type MachineGitHostsDiscoverResult,
} from '@/queries/settings';
import { settingsRecordsCard } from './compact-layout';
import { CollapsibleSection, Field, FormMessage } from './form-primitives';
import { MachinePills, type MachinePillItem } from './machine-pills';

const styles = stylex.create({
  panel: { display: 'flex', flexDirection: 'column', gap: space[4], minWidth: 0 },
  stack: { display: 'flex', flexDirection: 'column', gap: space[3] },
  band: {
    flexWrap: 'wrap',
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    paddingInline: space[3],
    paddingBlock: space[2],
  },
  bandIcon: { width: '14px', height: '14px', flexShrink: 0, color: colors.secondaryLabel },
  bandTitle: { margin: 0, fontSize: uiText.footnoteSize, fontWeight: 600, color: colors.label },
  bandActions: {
    flexWrap: 'wrap',
    marginInlineStart: 'auto',
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
  },
  bandNote: {
    margin: 0,
    paddingInline: space[3],
    paddingBottom: space[3],
    fontSize: uiText.footnoteSize,
    color: colors.secondaryLabel,
  },
  bandNotePadded: { paddingTop: space[3] },
  pills: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: space[2],
    paddingInline: space[3],
    paddingBottom: space[3],
  },
  pill: {
    display: 'inline-flex',
    alignItems: 'center',
    maxWidth: '100%',
    minWidth: 0,
    padding: `calc(${space[1]} / 2)`,
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 5%)`,
    boxShadow: `inset 0 0 0 1px color-mix(in oklab, transparent, ${colors.label} 8%)`,
  },
  activePill: {
    backgroundColor: `color-mix(in oklab, transparent, ${colors.accent} 8%)`,
    boxShadow: `inset 0 0 0 1px color-mix(in oklab, transparent, ${colors.accent} 42%)`,
  },
  pillButton: { flexShrink: 1, minWidth: 0 },
  truncate: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 },
  pillStatus: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1],
    flexShrink: 0,
    color: colors.secondaryLabel,
    fontWeight: 400,
  },
  account: { color: colors.secondaryLabel, fontWeight: 400 },

  row: {
    paddingInline: space[3],
    paddingBlock: space[3],
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: `color-mix(in oklab, transparent, ${colors.label} 8%)`,
    overflowWrap: 'anywhere',
  },
  line: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: space[2] },
  rowMain: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
    flex: '1 1 200px',
    minWidth: 0,
  },
  rowName: { fontWeight: 600, color: colors.label },
  rowMeta: {
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: space[1.5],
    fontSize: uiText.footnoteSize,
    color: colors.secondaryLabel,
  },
  connected: { color: colors.success },
  rowError: {
    margin: 0,
    fontSize: uiText.footnoteSize,
    color: colors.destructive,
    lineHeight: 1.35,
  },
  details: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    overflowWrap: 'anywhere',
    maxHeight: '60dvh',
    overflowY: 'auto',
    fontSize: uiText.footnoteSize,
    color: colors.secondaryLabel,
  },
  icon12: { width: '12px', height: '12px', flexShrink: 0 },
  icon14: { width: '14px', height: '14px', flexShrink: 0 },
  dialogBody: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
    paddingBlock: space[2],
    maxHeight: '65dvh',
    overflowY: 'auto',
  },
  checkboxRow: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    fontSize: uiText.subheadlineSize,
    color: colors.label,
    cursor: 'pointer',
  },
  tokenBar: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    fontSize: uiText.captionSize,
    color: colors.secondaryLabel,
  },
  tokenBarActions: {
    marginInlineStart: 'auto',
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
  },
  tokenLinkIcon: { width: '12px', height: '12px', flexShrink: 0 },
  testBanner: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: space[2],
    paddingInline: space[3],
    paddingBlock: space[2],
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    fontSize: uiText.footnoteSize,
    lineHeight: 1.35,
  },
  testOk: {
    backgroundColor: `color-mix(in oklab, transparent, ${colors.success} 12%)`,
    color: colors.label,
  },
  testFail: {
    backgroundColor: `color-mix(in oklab, transparent, ${colors.destructive} 10%)`,
    color: colors.destructive,
  },
  waking: {
    alignItems: 'center',
    backgroundColor: `color-mix(in oklab, transparent, ${colors.secondaryLabel} 10%)`,
    color: colors.secondaryLabel,
  },
  dialogFooterActions: {
    flexWrap: 'wrap',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    width: '100%',
    gap: space[2],
  },
  dialogFooterRight: {
    marginInlineStart: 'auto',
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
  },
});

type Translate = ReturnType<typeof useTranslation>['t'];

/** `onWaking` fires when the machine must be woken before the request can be sent. */
type GitHostRequestOptions = { onWaking?: () => void };

function statusBadgeLabel(status: MachineGitHostSummary['status'], t: Translate): string {
  switch (status) {
    case 'connected':
      return t('settings.gitHosts.statusConnected', 'Connected');
    case 'unauthenticated':
      return t('settings.gitHosts.statusUnauthenticated', 'Auth required');
    case 'unreachable':
      return t('settings.gitHosts.statusUnreachable', 'Unreachable');
    default:
      return t('settings.gitHosts.statusUnconfigured', 'Not checked');
  }
}

function sourceBadgeLabel(source: MachineGitHostSummary['source'], t: Translate): string {
  switch (source) {
    case 'manual':
      return t('settings.gitHosts.sourceManual', 'Configured');
    case 'cli':
      return t('settings.gitHosts.sourceCli', 'glab CLI');
    default:
      return t('settings.gitHosts.sourceBuiltin', 'Built-in');
  }
}

type InstanceRow = {
  id: string;
  host?: MachineGitHostSummary;
  candidate?: DiscoveredGitHostCandidate;
};

function instanceStatus({ host, candidate }: InstanceRow) {
  if (host && host.status !== 'unconfigured') return host.status;
  switch (candidate?.probeStatus) {
    case 'gitlab-ready':
      return host ? 'connected' : 'ready';
    case 'gitlab-auth-required':
      return 'unauthenticated';
    case 'tls-error':
      return 'tls-error';
    case 'unreachable':
      return 'unreachable';
    default:
      return host ? 'unconfigured' : 'detected';
  }
}

type TokenAction = { kind: 'keep' } | { kind: 'set'; value: string } | { kind: 'clear' };

type EditorDraft = {
  mode: { kind: 'create' } | { kind: 'edit'; instanceId: string; hasExistingToken: boolean };
  baseUrl: string;
  displayName: string;
  authMode: GitHostAuthMode;
  tokenAction: TokenAction;
  envVar: string;
  sshHostsRaw: string;
  caFile: string;
  insecureSkipVerify: boolean;
  calloutHint?: string;
};

function makeEmptyDraft(): EditorDraft {
  return {
    mode: { kind: 'create' },
    baseUrl: '',
    displayName: '',
    authMode: 'auto',
    tokenAction: { kind: 'keep' },
    envVar: '',
    sshHostsRaw: '',
    caFile: '',
    insecureSkipVerify: false,
  };
}

function makeDraftFromHost(host: MachineGitHostSummary): EditorDraft {
  return {
    mode: { kind: 'edit', instanceId: host.id, hasExistingToken: host.hasToken },
    baseUrl: host.baseUrl,
    displayName: host.displayName ?? '',
    authMode: host.authMode,
    tokenAction: { kind: 'keep' },
    envVar: host.envVar ?? '',
    sshHostsRaw: (host.sshHosts ?? []).join(', '),
    caFile: host.tls?.caFile ?? '',
    insecureSkipVerify: Boolean(host.tls?.insecureSkipVerify),
  };
}

function makeDraftFromDiscovered(candidate: DiscoveredGitHostCandidate, t: Translate): EditorDraft {
  const calloutHint =
    candidate.probeStatus === 'tls-error'
      ? t(
          'settings.gitHosts.discoveredTlsHint',
          'This server uses an untrusted or internal certificate. Configure your enterprise CA file under Advanced below, then add a Personal Access Token if needed.'
        )
      : candidate.probeStatus === 'gitlab-auth-required'
        ? t(
            'settings.gitHosts.discoveredAuthHint',
            'Detected this GitLab host on your machine. Paste a read_api Personal Access Token to enable MR tracking.'
          )
        : undefined;
  return {
    ...makeEmptyDraft(),
    baseUrl: candidate.baseUrl,
    displayName: candidate.displayName ?? '',
    authMode: candidate.probeStatus === 'gitlab-auth-required' ? 'pat' : 'auto',
    sshHostsRaw: candidate.sshHosts.join(', '),
    ...(calloutHint ? { calloutHint } : {}),
  };
}

function draftToInput(
  draft: EditorDraft,
  t: Translate
): { ok: true; input: GitHostUpsertInput } | { ok: false; error: string } {
  const normalizedUrl = normalizeUserGitHostUrl(draft.baseUrl);
  if (!normalizedUrl) {
    return {
      ok: false,
      error: t(
        'settings.gitHosts.invalidUrl',
        'Enter a valid http:// or https:// GitLab URL (e.g. https://git.corp.internal).'
      ),
    };
  }
  const sshHosts = draft.sshHostsRaw
    .split(/[,\n]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
  const caFile = draft.caFile.trim();
  const tls =
    caFile || draft.insecureSkipVerify
      ? {
          ...(caFile ? { caFile } : {}),
          ...(draft.insecureSkipVerify ? { insecureSkipVerify: true } : {}),
        }
      : null;
  const token =
    draft.tokenAction.kind === 'clear'
      ? null
      : draft.tokenAction.kind === 'set' && draft.tokenAction.value.trim()
        ? draft.tokenAction.value.trim()
        : undefined;
  return {
    ok: true,
    input: {
      ...(draft.mode.kind === 'edit' ? { id: draft.mode.instanceId } : {}),
      kind: 'gitlab',
      baseUrl: normalizedUrl,
      ...(draft.displayName.trim() ? { displayName: draft.displayName.trim() } : {}),
      sshHosts,
      authMode: draft.authMode,
      ...(draft.envVar.trim() ? { envVar: draft.envVar.trim() } : {}),
      tls,
      ...(token !== undefined ? { token } : {}),
    },
  };
}

const EMPTY_HOSTS: MachineGitHostSummary[] = [];
const EMPTY_DISCOVERED: DiscoveredGitHostCandidate[] = [];

/**
 * TanStack Query backed hook for machine-local Git host RPCs.
 * Keeps `list` and `discover` on sibling keys so mutations cancel only `list`
 * without disturbing discovery, while still painting discovered snapshots ahead
 * of a slow `list` probe.
 */
export function useMachineGitHosts(
  machineId: MachineId,
  enabled: boolean,
  t: Translate,
  onConnected?: (id: string) => void
) {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const workspaceId = runtime?.workspaceId ?? '';
  const queryClient = useLodyQueryClient();
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());

  const tRef = useRef(t);
  tRef.current = t;
  const activeRef = useRef(true);

  useEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
    };
  }, [machineId]);

  const prepareMachine = usePrepareCloudMachineForRequest();
  /**
   * Every Git host request runs on the machine's daemon. A ready cloud machine shows
   * online while asleep, so wake it and wait for its heartbeat before sending.
   */
  const requestGitHost = useCallback(
    async (
      operation: MachineGitHostControlOperation,
      options?: GitHostRequestOptions
    ): Promise<MachineGitHostControlResult> => {
      if (!runtime) {
        return {
          type: 'machine/git-host-control',
          ok: false,
          error: tRef.current(
            'settings.gitHosts.runtimeUnavailable',
            'This machine is not connected. Try again when it is online.'
          ),
        };
      }
      const ready = await prepareMachine(machineId, options);
      if (!ready.ok) {
        return {
          type: 'machine/git-host-control',
          ok: false,
          error:
            ready.reason === 'wake_failed'
              ? tRef.current(
                  'settings.gitHosts.wakeFailed',
                  'Could not wake this cloud machine. Try again.'
                )
              : tRef.current(
                  'settings.gitHosts.wakeTimeout',
                  'This cloud machine is still starting. Try again in a moment.'
                ),
        };
      }
      return await runtime.requestMachineGitHostControl(machineId, operation);
    },
    [machineId, prepareMachine, runtime]
  );

  const hostsQueryKey = useMemo(
    () => settingsMachineRpcKeys.gitHosts(workspaceId, machineId),
    [workspaceId, machineId]
  );
  const discoverQueryKey = useMemo(
    () => settingsMachineRpcKeys.gitHostsDiscover(workspaceId, machineId),
    [workspaceId, machineId]
  );

  const hostsQuery = useQuery(
    gitHostsQueryOptions({
      runtime,
      workspaceId,
      machineId,
      enabled,
      requestGitHost,
      errorFallback: t('settings.gitHosts.loadError', 'Failed to load Git hosts.'),
    }),
    queryClient
  );
  const discoverQuery = useQuery(
    gitHostsDiscoverQueryOptions({
      runtime,
      workspaceId,
      machineId,
      enabled,
      requestGitHost,
    }),
    queryClient
  );

  const applyHosts = useCallback(
    (nextHosts: MachineGitHostSummary[]) => {
      void queryClient.cancelQueries({ queryKey: hostsQueryKey, exact: true });
      void queryClient.cancelQueries({ queryKey: discoverQueryKey, exact: true });
      queryClient.setQueryData<MachineGitHostSummary[]>(hostsQueryKey, nextHosts);
      queryClient.setQueryData<MachineGitHostsDiscoverResult | undefined>(
        discoverQueryKey,
        (previous) => (previous ? { discovered: previous.discovered } : previous)
      );
    },
    [discoverQueryKey, hostsQueryKey, queryClient]
  );

  const withBusy = useCallback(async <T,>(id: string, work: () => Promise<T>): Promise<T> => {
    setBusyIds((prev) => new Set(prev).add(id));
    try {
      return await work();
    } finally {
      if (activeRef.current) {
        setBusyIds((prev) => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
      }
    }
  }, []);

  const loadHosts = useCallback(
    async (options?: { probe?: boolean; forceRefresh?: boolean }) => {
      if (!runtime || !enabled) return;
      try {
        const nextHosts = await queryClient.fetchQuery({
          ...gitHostsQueryOptions({
            runtime,
            workspaceId,
            machineId,
            enabled: true,
            requestGitHost,
            errorFallback: tRef.current('settings.gitHosts.loadError', 'Failed to load Git hosts.'),
            probe: Boolean(options?.probe),
            forceRefresh: options?.forceRefresh,
          }),
          staleTime: 0,
        });
        if (options?.forceRefresh || nextHosts.length > 0) {
          queryClient.setQueryData<MachineGitHostsDiscoverResult | undefined>(
            discoverQueryKey,
            (previous) => (previous ? { discovered: previous.discovered } : previous)
          );
        }
      } catch {
        // Error state is surfaced via hostsQuery.error.
      }
    },
    [discoverQueryKey, enabled, machineId, queryClient, requestGitHost, runtime, workspaceId]
  );

  const scanDiscovered = useCallback(
    async (includeHosts = true) => {
      if (!runtime || !enabled) return;
      try {
        await queryClient.cancelQueries({ queryKey: discoverQueryKey, exact: true });
        await queryClient.fetchQuery({
          ...gitHostsDiscoverQueryOptions({
            runtime,
            workspaceId,
            machineId,
            enabled: true,
            requestGitHost,
            includeHosts,
          }),
          staleTime: 0,
        });
      } catch {
        // Discovery errors are non-fatal; existing hosts stay visible.
      }
    },
    [discoverQueryKey, enabled, machineId, queryClient, requestGitHost, runtime, workspaceId]
  );

  const hosts = useMemo(() => {
    if (hostsQuery.data && hostsQuery.data.length > 0) return hostsQuery.data;
    if (discoverQuery.data?.hosts && discoverQuery.data.hosts.length > 0) {
      return discoverQuery.data.hosts;
    }
    return hostsQuery.data ?? EMPTY_HOSTS;
  }, [discoverQuery.data?.hosts, hostsQuery.data]);
  const discovered = discoverQuery.data?.discovered ?? EMPTY_DISCOVERED;
  const loading = Boolean(enabled && runtime && hostsQuery.isFetching);
  const discovering = Boolean(enabled && runtime && discoverQuery.isFetching);
  const loadError =
    enabled && runtime && hostsQuery.isError
      ? hostsQuery.error instanceof Error
        ? hostsQuery.error.message
        : t('settings.gitHosts.loadError', 'Failed to load Git hosts.')
      : null;

  const upsertHost = useCallback(
    async (input: GitHostUpsertInput, options?: GitHostRequestOptions) => {
      if (!runtime) {
        return {
          ok: false as const,
          error: tRef.current(
            'settings.gitHosts.runtimeUnavailable',
            'This machine is not connected. Try again when it is online.'
          ),
        };
      }
      const result = await requestGitHost({ action: 'upsert', input }, options);
      // A save the user left running in the background still reports its outcome;
      // only this panel's state is skipped once it has gone.
      if (!result.ok) return { ok: false as const, error: result.error };
      invalidateGitLabMachineCache(machineId);
      if (result.hosts) applyHosts(result.hosts);
      if (activeRef.current && result.host?.status === 'connected') {
        onConnected?.(result.host.id);
      }
      return { ok: true as const };
    },
    [applyHosts, machineId, requestGitHost, runtime, onConnected]
  );

  const testDraft = useCallback(
    async (input: GitHostUpsertInput, options?: GitHostRequestOptions) => {
      if (!runtime) {
        return {
          ok: false as const,
          error: tRef.current(
            'settings.gitHosts.runtimeUnavailable',
            'This machine is not connected. Try again when it is online.'
          ),
        };
      }
      const result = await requestGitHost({ action: 'test', input }, options);
      if (!activeRef.current) return { ok: false as const, aborted: true as const };
      if (!result.ok || !result.testResult) {
        return {
          ok: false as const,
          error:
            (!result.ok && result.error) ||
            tRef.current('settings.gitHosts.testFailed', 'Connection test failed.'),
        };
      }
      return { ok: true as const, testResult: result.testResult };
    },
    [machineId, requestGitHost, runtime]
  );

  const quickAddCandidate = useCallback(
    async (candidate: DiscoveredGitHostCandidate) => {
      await withBusy(candidate.id, async () => {
        const res = await upsertHost({
          kind: 'gitlab',
          baseUrl: candidate.baseUrl,
          ...(candidate.displayName ? { displayName: candidate.displayName } : {}),
          ...(candidate.sshHosts.length > 0 ? { sshHosts: candidate.sshHosts } : {}),
          authMode: 'auto',
        });
        if (!res.ok) {
          toast.error(
            res.error || tRef.current('settings.gitHosts.saveFailed', 'Failed to save Git host.')
          );
          return;
        }
        toast.success(tRef.current('settings.gitHosts.saved', 'Git host saved on this machine.'));
      });
    },
    [upsertHost, withBusy]
  );

  const testRow = useCallback(
    async (host: MachineGitHostSummary) => {
      if (!runtime) return;
      await withBusy(host.id, async () => {
        const result = await requestGitHost({
          action: 'test',
          instanceId: host.id,
        });
        if (!result.ok) {
          if (activeRef.current) {
            toast.error(
              result.error ||
                tRef.current('settings.gitHosts.testFailed', 'Connection test failed.')
            );
          }
          return;
        }
        if (result.hosts) applyHosts(result.hosts);
        if (!activeRef.current) return;
        if (result.testResult?.ok) {
          toast.success(
            tRef.current('settings.gitHosts.testSuccess', 'Connected to {{host}}', {
              host: host.displayName ?? host.baseUrl,
            })
          );
        } else {
          toast.error(
            result.testResult?.error ??
              tRef.current('settings.gitHosts.testFailed', 'Connection test failed.')
          );
        }
      });
    },
    [applyHosts, machineId, requestGitHost, runtime, withBusy]
  );

  const { update: updateProjects } = useGitLabProjects();
  const removeRow = useCallback(
    async (host: MachineGitHostSummary) => {
      if (!runtime) return;
      await withBusy(host.id, async () => {
        const result = await requestGitHost({
          action: 'remove',
          instanceId: host.id,
        });
        if (!result.ok) {
          if (activeRef.current) {
            toast.error(
              result.error ||
                tRef.current('settings.gitHosts.removeFailed', 'Failed to remove Git host.')
            );
          }
          return;
        }
        invalidateGitLabMachineCache(machineId);
        if (result.hosts) applyHosts(result.hosts);
        updateProjects(machineId, { removeInstance: host.id });
        // A probe made with the removed token no longer describes this instance.
        queryClient.setQueryData<MachineGitHostsDiscoverResult | undefined>(
          discoverQueryKey,
          (previous) =>
            previous
              ? { discovered: previous.discovered.filter((item) => item.id !== host.id) }
              : previous
        );
        if (!activeRef.current) return;
        void scanDiscovered(false);
        toast.success(
          tRef.current('settings.gitHosts.removed', 'Removed {{host}}', {
            host: host.displayName ?? host.baseUrl,
          })
        );
      });
    },
    [
      applyHosts,
      discoverQueryKey,
      machineId,
      queryClient,
      requestGitHost,
      runtime,
      scanDiscovered,
      updateProjects,
      withBusy,
    ]
  );

  const instances = useMemo(() => {
    const rows = new Map<string, InstanceRow>();
    for (const host of hosts) rows.set(host.id, { id: host.id, host });
    for (const candidate of discovered) {
      const host = rows.get(candidate.id)?.host;
      rows.set(candidate.id, { id: candidate.id, host, candidate });
    }
    return [...rows.values()].sort(
      (a, b) =>
        Number(instanceStatus(b) === 'connected') - Number(instanceStatus(a) === 'connected')
    );
  }, [discovered, hosts]);

  return {
    hosts,
    instances,
    loading,
    discovering,
    loadError,
    busyIds,
    loadHosts,
    scanDiscovered,
    upsertHost,
    testDraft,
    quickAddCandidate,
    testRow,
    removeRow,
  };
}

function GitHostEditorDialog({
  initialDraft,
  onClose,
  onTest,
  onSave,
}: {
  initialDraft: EditorDraft;
  onClose: () => void;
  onTest: (
    input: GitHostUpsertInput,
    options?: GitHostRequestOptions
  ) => Promise<
    | { ok: true; testResult: GitHostConnectionTestResult }
    | { ok: false; error?: string; aborted?: true }
  >;
  /** Saves in the background; the owner has already closed the dialog. */
  onSave: (input: GitHostUpsertInput, draft: EditorDraft) => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<EditorDraft>(initialDraft);
  const [formError, setFormError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<GitHostConnectionTestResult | null>(null);
  const [testing, setTesting] = useState(false);
  /** The machine is being woken for the request in flight. */
  const [waking, setWaking] = useState(false);

  const mountedRef = useRef(true);
  const testReqIdRef = useRef(0);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      testReqIdRef.current += 1;
    };
  }, []);

  const patchDraft = (patch: Partial<EditorDraft>) => {
    testReqIdRef.current += 1;
    setFormError(null);
    setTestResult(null);
    setDraft((prev) => ({ ...prev, ...patch }));
  };
  const isEdit = draft.mode.kind === 'edit';
  const hasExistingToken = draft.mode.kind === 'edit' && draft.mode.hasExistingToken;
  const advancedCount =
    (draft.displayName.trim() ? 1 : 0) +
    (draft.authMode === 'auto' && draft.envVar.trim() ? 1 : 0) +
    (draft.sshHostsRaw.trim() ? 1 : 0) +
    (draft.caFile.trim() ? 1 : 0) +
    (draft.insecureSkipVerify ? 1 : 0);

  const envField = (
    <Field
      label={t('settings.gitHosts.envVarLabel', 'Custom env var (optional)')}
      hint={t(
        'settings.gitHosts.envVarHint',
        'Defaults to GITLAB_TOKEN / GL_TOKEN when GITLAB_HOST matches.'
      )}
    >
      <Input
        value={draft.envVar}
        placeholder="CORP_GITLAB_TOKEN"
        onChange={(e) => patchDraft({ envVar: e.target.value })}
      />
    </Field>
  );

  const handleTest = async () => {
    const reqId = ++testReqIdRef.current;
    setFormError(null);
    setTestResult(null);
    const built = draftToInput(draft, t);
    if (!built.ok) {
      setFormError(built.error);
      return;
    }
    setTesting(true);
    try {
      const res = await onTest(built.input, {
        onWaking: () => {
          if (mountedRef.current && reqId === testReqIdRef.current) setWaking(true);
        },
      });
      if (!mountedRef.current || reqId !== testReqIdRef.current) return;
      if ('aborted' in res && res.aborted) return;
      if (!res.ok) {
        setFormError(res.error || t('settings.gitHosts.testFailed', 'Connection test failed.'));
        return;
      }
      setTestResult(res.testResult);
    } finally {
      if (mountedRef.current && reqId === testReqIdRef.current) {
        setTesting(false);
        setWaking(false);
      }
    }
  };

  const handleSave = () => {
    setFormError(null);
    const built = draftToInput(draft, t);
    if (!built.ok) {
      setFormError(built.error);
      return;
    }
    onSave(built.input, draft);
  };

  /** Closing never blocks; a running test is dropped. */
  const dismiss = () => {
    testReqIdRef.current += 1;
    onClose();
  };

  const normalizedDraftBaseUrl = normalizeUserGitHostUrl(draft.baseUrl);
  const createTokenUrl = normalizedDraftBaseUrl
    ? `${normalizedDraftBaseUrl}/-/user_settings/personal_access_tokens?name=Lody&scopes=api`
    : null;

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) dismiss();
      }}
    >
      <Dialog.Content style={{ width: 'min(540px, 94dvw)', maxWidth: 'none' }}>
        <Dialog.Header>
          <Dialog.Title>
            {isEdit
              ? t('settings.gitHosts.editTitle', 'Configure GitLab instance')
              : t('settings.gitHosts.addTitle', 'Add GitLab instance')}
          </Dialog.Title>
          <Dialog.Description>
            {t(
              'settings.gitHosts.dialogDescription',
              'Stored locally on this machine. Credentials never sync to the cloud or leave the machine.'
            )}
          </Dialog.Description>
        </Dialog.Header>

        <form
          onSubmit={(event) => {
            event.preventDefault();
            handleSave();
          }}
        >
          <div {...stylex.props(styles.dialogBody)}>
            {draft.calloutHint ? (
              <FormMessage tone="warning">{draft.calloutHint}</FormMessage>
            ) : null}
            {formError ? <FormMessage tone="error">{formError}</FormMessage> : null}
            {waking && testing ? (
              <div role="status" {...stylex.props(styles.testBanner, styles.waking)}>
                <Spinner size="small" />
                <span>
                  {t(
                    'settings.gitHosts.wakingTest',
                    'Waking the cloud machine. The test runs once it is online.'
                  )}
                </span>
              </div>
            ) : null}

            {testResult ? (
              <div
                role="status"
                {...stylex.props(
                  styles.testBanner,
                  testResult.ok ? styles.testOk : styles.testFail
                )}
              >
                {testResult.ok ? (
                  <CheckCircle2 {...stylex.props(styles.icon14)} />
                ) : (
                  <XCircle {...stylex.props(styles.icon14)} />
                )}
                <span>
                  {testResult.ok
                    ? t(
                        'settings.gitHosts.testOkDetail',
                        'Connected{{account}}{{version}} ({{api}}).',
                        {
                          account: testResult.account ? ` as @${testResult.account}` : '',
                          version: testResult.serverVersion
                            ? ` · GitLab ${testResult.serverVersion}`
                            : '',
                          api: testResult.graphqlSupported === false ? 'REST v4' : 'GraphQL',
                        }
                      )
                    : (testResult.error ??
                      t('settings.gitHosts.testFailed', 'Connection test failed.'))}
                </span>
              </div>
            ) : null}

            <Field
              label={t('settings.gitHosts.urlLabel', 'GitLab URL')}
              hint={
                !isEdit &&
                t(
                  'settings.gitHosts.urlHint',
                  'Supports custom ports and relative subpaths, e.g. https://git.corp.internal or https://corp.com/gitlab.'
                )
              }
            >
              <Input
                value={draft.baseUrl}
                disabled={isEdit}
                placeholder="https://git.corp.internal"
                onChange={(e) => patchDraft({ baseUrl: e.target.value })}
              />
            </Field>

            <Field
              label={t('settings.gitHosts.authModeField', 'Authentication mode')}
              hint={
                draft.authMode === 'auto' &&
                t(
                  'settings.gitHosts.authModeHint',
                  'Auto checks stored PAT, environment variable, then local glab CLI configuration.'
                )
              }
            >
              <Select.Root
                value={draft.authMode}
                onValueChange={(value) => {
                  if (value) patchDraft({ authMode: value as GitHostAuthMode });
                }}
              >
                <Select.Trigger>
                  <Select.Value />
                </Select.Trigger>
                <Select.Content>
                  <Select.Item value="auto">
                    {t('settings.gitHosts.authAuto', 'Auto (PAT → Env → glab CLI)')}
                  </Select.Item>
                  <Select.Item value="pat">
                    {t('settings.gitHosts.authPat', 'Personal Access Token (PAT)')}
                  </Select.Item>
                  <Select.Item value="env">
                    {t('settings.gitHosts.authEnv', 'Environment Variable')}
                  </Select.Item>
                  <Select.Item value="cli">
                    {t('settings.gitHosts.authCli', 'Local glab CLI')}
                  </Select.Item>
                </Select.Content>
              </Select.Root>
            </Field>

            {draft.authMode === 'auto' || draft.authMode === 'pat' ? (
              <Field
                label={t('settings.gitHosts.tokenLabel', 'Personal Access Token (write-only)')}
                hint={t(
                  'settings.gitHosts.tokenHint',
                  'Needs read_api scope to observe Merge Requests and pipeline status. Saved with 0600 permissions on this machine.'
                )}
              >
                <Input
                  type="password"
                  autoComplete="off"
                  value={draft.tokenAction.kind === 'set' ? draft.tokenAction.value : ''}
                  placeholder={
                    hasExistingToken && draft.tokenAction.kind !== 'clear'
                      ? t(
                          'settings.gitHosts.tokenKeepPlaceholder',
                          '•••••••• (leave blank to keep stored token)'
                        )
                      : 'glpat-...'
                  }
                  onChange={(e) =>
                    patchDraft({
                      tokenAction: e.target.value
                        ? { kind: 'set', value: e.target.value }
                        : { kind: 'keep' },
                    })
                  }
                />
                {hasExistingToken || createTokenUrl ? (
                  <div {...stylex.props(styles.tokenBar)}>
                    {hasExistingToken ? (
                      <span>
                        {draft.tokenAction.kind === 'clear'
                          ? t(
                              'settings.gitHosts.tokenWillClear',
                              'Stored token will be cleared on save.'
                            )
                          : t(
                              'settings.gitHosts.tokenStored',
                              'A token is currently stored on this machine.'
                            )}
                      </span>
                    ) : null}
                    <div {...stylex.props(styles.tokenBarActions)}>
                      {createTokenUrl ? (
                        <Button
                          variant="ghost"
                          size="mini"
                          render={
                            <a href={createTokenUrl} target="_blank" rel="noopener noreferrer" />
                          }
                        >
                          {t('settings.gitHosts.createTokenLink', 'Create token on GitLab')}
                          <ExternalLink {...stylex.props(styles.tokenLinkIcon)} />
                        </Button>
                      ) : null}
                      {hasExistingToken ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="mini"
                          onClick={() =>
                            patchDraft({
                              tokenAction:
                                draft.tokenAction.kind === 'clear'
                                  ? { kind: 'keep' }
                                  : { kind: 'clear' },
                            })
                          }
                        >
                          {draft.tokenAction.kind === 'clear'
                            ? t('settings.gitHosts.undoClearToken', 'Keep token')
                            : t('settings.gitHosts.clearToken', 'Clear stored token')}
                        </Button>
                      ) : null}
                    </div>
                  </div>
                ) : null}
              </Field>
            ) : null}

            {draft.authMode === 'env' ? envField : null}

            <CollapsibleSection
              title={t('settings.gitHosts.advancedTitle', 'Advanced settings')}
              count={advancedCount}
              defaultOpen={Boolean(
                draft.caFile ||
                draft.insecureSkipVerify ||
                (draft.calloutHint && draft.authMode !== 'pat')
              )}
            >
              <Field label={t('settings.gitHosts.nameLabel', 'Display name (optional)')}>
                <Input
                  value={draft.displayName}
                  placeholder={t('settings.gitHosts.namePlaceholder', 'Company GitLab')}
                  onChange={(e) => patchDraft({ displayName: e.target.value })}
                />
              </Field>

              {draft.authMode === 'auto' ? envField : null}
              <Field
                label={t('settings.gitHosts.sshHostsLabel', 'SSH host aliases')}
                hint={t(
                  'settings.gitHosts.sshHostsHint',
                  'Comma-separated SSH hostnames or ~/.ssh/config aliases that map to this instance (e.g. git-ssh.corp.internal, corp-gl).'
                )}
              >
                <Input
                  value={draft.sshHostsRaw}
                  placeholder="git-ssh.corp.internal, gitlab-corp"
                  onChange={(e) => patchDraft({ sshHostsRaw: e.target.value })}
                />
              </Field>

              <Field
                label={t('settings.gitHosts.caFileLabel', 'Custom CA certificate file (PEM)')}
                hint={t(
                  'settings.gitHosts.caFileHint',
                  'Path on this machine to an enterprise root or intermediate CA bundle.'
                )}
              >
                <Input
                  value={draft.caFile}
                  placeholder="/etc/ssl/certs/corp-root-ca.pem"
                  onChange={(e) => patchDraft({ caFile: e.target.value })}
                />
              </Field>

              <label {...stylex.props(styles.checkboxRow)}>
                <Checkbox
                  checked={draft.insecureSkipVerify}
                  onCheckedChange={(checked) =>
                    patchDraft({ insecureSkipVerify: Boolean(checked) })
                  }
                />
                <span>
                  {t(
                    'settings.gitHosts.insecureSkipVerifyLabel',
                    'Skip TLS certificate verification for this instance'
                  )}
                </span>
              </label>
              {draft.insecureSkipVerify ? (
                <FormMessage tone="warning">
                  {t(
                    'settings.gitHosts.insecureSkipVerifyWarning',
                    'Disables HTTPS certificate verification for this host only. Prefer configuring a custom CA bundle whenever possible.'
                  )}
                </FormMessage>
              ) : null}
            </CollapsibleSection>
          </div>

          <Dialog.Footer>
            <div {...stylex.props(styles.dialogFooterActions)}>
              <Button
                type="button"
                variant="secondary"
                size="small"
                disabled={testing}
                onClick={() => void handleTest()}
              >
                {testing ? <Spinner size="small" /> : <PlugZap {...stylex.props(styles.icon12)} />}
                {t('settings.gitHosts.test', 'Test connection')}
              </Button>
              <div {...stylex.props(styles.dialogFooterRight)}>
                <Button type="button" variant="ghost" size="small" onClick={dismiss}>
                  {t('common.cancel', 'Cancel')}
                </Button>
                <Button type="submit" variant="primary" size="small">
                  {t('common.save', 'Save')}
                </Button>
              </div>
            </div>
          </Dialog.Footer>
        </form>
      </Dialog.Content>
    </Dialog.Root>
  );
}

function GitLabProjects({
  machine,
  host,
}: {
  machine: MachineViewMeta;
  host: MachineGitHostSummary;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const { update } = useGitLabProjects();
  const selected = useSelectedGitLabProjects(machine.id).filter(
    (repo) => repo.instanceId === host.id
  );
  const enabled = new Set(selected.map((repo) => remoteRepoKey(repo.remoteRepo)));
  const { repos, isLoading, error, refresh, nextPage, supported } = useGitLabMachineRepos({
    machineId: machine.id,
    machineMeta: machine,
    instanceId: host.id,
    query,
    page,
  });
  const returned = new Set(repos.map((repo) => remoteRepoKey(repo.remoteRepo)));
  const extra =
    page === 1
      ? selected.filter(
          (repo) =>
            !returned.has(remoteRepoKey(repo.remoteRepo)) &&
            repo.remoteRepo.repoPath.toLowerCase().includes(query.trim().toLowerCase())
        )
      : [];
  const visible = [...extra, ...repos];
  return (
    <section {...stylex.props(settingsRecordsCard)}>
      <div {...stylex.props(styles.band)}>
        <h3 {...stylex.props(styles.bandTitle)}>
          {t('settings.gitHosts.projects', 'GitLab projects')} ·{' '}
          {host.baseUrl.replace(/^https?:\/\//, '')}
        </h3>
        <div {...stylex.props(styles.bandActions)}>
          <span {...stylex.props(styles.rowMeta)}>
            {t('settings.gitHosts.selected', '{{count}} selected', { count: selected.length })}
          </span>
          {supported ? (
            <Button
              variant="ghost"
              size="mini"
              disabled={isLoading}
              onClick={() => void refresh()}
              aria-label={t('common.refresh', 'Refresh')}
            >
              <RefreshCw {...stylex.props(styles.icon12)} />
            </Button>
          ) : null}
        </div>
      </div>
      {!supported ? (
        <p {...stylex.props(styles.bandNote)}>{t('settings.gitHosts.upgradeHint')}</p>
      ) : (
        <>
          <p {...stylex.props(styles.bandNote)}>
            {t(
              'settings.gitHosts.projectHint',
              'Turn on projects to select them in new chats on this device.'
            )}
          </p>
          <div {...stylex.props(styles.bandNote)}>
            <Input
              type="search"
              size="small"
              maxLength={256}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setPage(1);
              }}
              placeholder={t('repos.search')}
              aria-label={t('repos.search')}
            />
          </div>
          {error ? (
            <p role="alert" {...stylex.props(styles.bandNote, styles.rowError)}>
              {error}
            </p>
          ) : null}
          {isLoading ? (
            <p {...stylex.props(styles.bandNote)}>
              <Spinner size="small" /> {t('common.loading', 'Loading...')}
            </p>
          ) : null}
          {!isLoading && !error && !visible.length ? (
            <p {...stylex.props(styles.bandNote)}>
              {t('settings.gitHosts.noProjects', 'No projects found.')}
            </p>
          ) : null}
          {visible.map((repo) => {
            const key = remoteRepoKey(repo.remoteRepo);
            return (
              <div key={key} {...stylex.props(styles.row, styles.line)}>
                <span {...stylex.props(styles.rowMain)}>{repo.remoteRepo.repoPath}</span>
                <Switch
                  aria-label={repo.remoteRepo.repoPath}
                  checked={enabled.has(key)}
                  onCheckedChange={(checked) =>
                    update(machine.id, { project: repo, enabled: checked })
                  }
                />
              </div>
            );
          })}
          {page > 1 || nextPage ? (
            <div {...stylex.props(styles.band)}>
              <Button
                variant="ghost"
                size="mini"
                disabled={isLoading || page === 1}
                onClick={() => setPage(page - 1)}
              >
                {t('sessions.fileViewer.previousPage', 'Previous page')}
              </Button>
              <span>{page}</span>
              <Button
                variant="ghost"
                size="mini"
                disabled={isLoading || !nextPage || nextPage > 100}
                onClick={() => nextPage && setPage(nextPage)}
              >
                {t('sessions.fileViewer.nextPage', 'Next page')}
              </Button>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}

function GitLabInstancePill({
  row,
  state,
  onConfigure,
  onProjects,
  active,
}: {
  onProjects: () => void;
  active: boolean;
  row: InstanceRow;
  state: ReturnType<typeof useMachineGitHosts>;
  onConfigure: (draft: EditorDraft) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const { id, host, candidate } = row;
  const baseUrl = host?.baseUrl ?? candidate?.baseUrl;
  if (!baseUrl) return null;
  const address = baseUrl.replace(/^https:\/\//, '');
  const name = host?.displayName ?? candidate?.displayName;
  const status = instanceStatus(row);
  const connected = status === 'connected';
  const account =
    host?.account ?? (connected || status === 'ready' ? candidate?.account : undefined);
  const version = host?.serverVersion ?? candidate?.serverVersion;
  const aliases = [...new Set([...(host?.sshHosts ?? []), ...(candidate?.sshHosts ?? [])])];
  const busy = state.busyIds.has(id);

  const label =
    status === 'ready'
      ? t('settings.gitHosts.ready', 'Ready to connect')
      : status === 'tls-error'
        ? t('settings.gitHosts.discoveredTlsRequired', 'Custom CA required')
        : status === 'detected'
          ? t('settings.gitHosts.discoveredCandidate', 'Detected')
          : statusBadgeLabel(status, t);
  const configure = () => {
    setOpen(false);
    if (host) {
      const draft = makeDraftFromHost(host);
      if (
        status === 'unauthenticated' &&
        host.source === 'builtin' &&
        host.authMode === 'auto' &&
        !host.hasToken
      )
        draft.authMode = 'pat';
      if (status === 'tls-error') draft.calloutHint = t('settings.gitHosts.discoveredTlsHint');
      onConfigure(draft);
    } else if (candidate) {
      if (status === 'ready' && candidate.hasCredential) void state.quickAddCandidate(candidate);
      else onConfigure(makeDraftFromDiscovered(candidate, t));
    }
  };
  const action =
    connected || host?.source === 'manual' || status === 'tls-error' || status === 'unreachable'
      ? t('settings.gitHosts.configure', 'Configure')
      : t('settings.gitHosts.connect', 'Connect');
  const detailsLabel = t('settings.gitHosts.details', 'Details');
  return (
    <div
      role="group"
      aria-label={address}
      {...stylex.props(styles.pill, active && styles.activePill)}
    >
      <Button
        type="button"
        variant="ghost"
        shape="pill"
        size="mini"
        xstyle={styles.pillButton}
        disabled={busy}
        aria-pressed={connected ? active : undefined}
        title={connected ? address : action}
        aria-label={`${address} · ${label}${account ? ' @' + account : ''} · ${connected ? t('settings.gitHosts.choose', 'Select projects') : action}`}
        onClick={connected ? onProjects : configure}
      >
        <span {...stylex.props(styles.truncate, styles.rowName)}>{address}</span>
        <span
          {...stylex.props(
            styles.pillStatus,
            connected && styles.connected,
            (status === 'unreachable' || status === 'tls-error') && styles.rowError
          )}
        >
          {busy ? (
            <Spinner size="small" />
          ) : connected ? (
            <CheckCircle2 aria-hidden {...stylex.props(styles.icon12)} />
          ) : null}
          {label}
        </span>
        {account ? (
          <span {...stylex.props(styles.truncate, styles.account)}>@{account}</span>
        ) : null}
        {host?.tls?.insecureSkipVerify ? (
          <ShieldAlert
            role="img"
            aria-label={t('settings.gitHosts.insecureTls', 'TLS unverified')}
            {...stylex.props(styles.icon12, styles.rowError)}
          />
        ) : null}
      </Button>
      <Popover.Root open={open} onOpenChange={setOpen}>
        <Popover.Trigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="mini"
              shape="pill"
              icon
              aria-label={detailsLabel}
              title={detailsLabel}
            />
          }
        >
          <Ellipsis aria-hidden {...stylex.props(styles.icon14)} />
        </Popover.Trigger>
        <Popover.Content side="bottom" align="start" width={320} maxWidth="90dvw">
          <div {...stylex.props(styles.details)}>
            <strong {...stylex.props(styles.rowName)}>{baseUrl}</strong>
            {name && name !== address && name !== baseUrl && name !== 'GitLab' ? (
              <span>{name}</span>
            ) : null}
            {host?.tls?.insecureSkipVerify ? (
              <span {...stylex.props(styles.rowError)}>
                {t('settings.gitHosts.insecureTls', 'TLS unverified')}
              </span>
            ) : null}
            <div {...stylex.props(styles.line)}>
              {version ? <span>GitLab {version}</span> : null}
              {host ? <span>{sourceBadgeLabel(host.source, t)}</span> : null}
              {host?.source !== 'cli' && candidate?.sources.includes('glab') ? (
                <span>glab CLI</span>
              ) : null}
              {candidate?.sources.includes('env') ? <span>GITLAB_HOST</span> : null}
              {host?.hasToken ? <span>{t('settings.gitHosts.patSaved', 'PAT')}</span> : null}
              {host?.tls?.caFile ? (
                <span>{t('settings.gitHosts.customCa', 'Custom CA')}</span>
              ) : null}
            </div>
            {host ? (
              <span>
                {t('settings.gitHosts.authModeLabel', 'Auth: {{mode}}', {
                  mode: {
                    auto: t('settings.gitHosts.authAuto'),
                    pat: t('settings.gitHosts.authPat'),
                    env: t('settings.gitHosts.authEnv'),
                    cli: t('settings.gitHosts.authCli'),
                  }[host.authMode],
                })}
              </span>
            ) : null}
            {candidate?.projectNames.length ? (
              <span>
                {t('settings.gitHosts.fromProjects', 'From projects: {{projects}}', {
                  projects: candidate.projectNames.join(', '),
                })}
              </span>
            ) : null}
            {aliases.length ? <span>SSH: {aliases.join(', ')}</span> : null}
            {host?.lastError || (!connected && candidate?.error) ? (
              <p {...stylex.props(styles.rowError)}>{host?.lastError ?? candidate?.error}</p>
            ) : null}
            <div {...stylex.props(styles.line)}>
              <Button
                type="button"
                variant="secondary"
                size="mini"
                disabled={busy}
                onClick={configure}
              >
                {action}
              </Button>
              {host ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="mini"
                  disabled={busy}
                  onClick={() => {
                    setOpen(false);
                    void state.testRow(host);
                  }}
                >
                  <PlugZap {...stylex.props(styles.icon12)} />
                  {t('settings.gitHosts.test', 'Test connection')}
                </Button>
              ) : null}
              {host?.source === 'manual' ? (
                <Button
                  type="button"
                  variant="ghost"
                  tone="destructive"
                  size="mini"
                  disabled={busy}
                  onClick={() => {
                    setOpen(false);
                    void state.removeRow(host);
                  }}
                >
                  <Trash2 {...stylex.props(styles.icon12)} />
                  {t('common.remove', 'Remove')}
                </Button>
              ) : null}
            </div>
          </div>
        </Popover.Content>
      </Popover.Root>
    </div>
  );
}

function MachineGitHostsSection({ machine }: { machine: MachineViewMeta }) {
  const { t } = useTranslation();
  const online = useMachineOnlineStatus(machine.id) === 'online';
  const supported = machineSupportsGitHostControl(machine);
  const [editorInitial, setEditorInitial] = useState<EditorDraft | null>(null);
  const editorOpenRef = useRef(false);
  editorOpenRef.current = editorInitial !== null;
  const saveForm = useConfirmedForm();

  const target = useAtomValue(settingsSelectedProjectKeyAtom);
  const [projectInstance, setProjectInstance] = useState<string | null>(() =>
    target?.startsWith('gitlab:') ? target.slice(7) : null
  );
  const state = useMachineGitHosts(machine.id, supported && online, t, setProjectInstance);
  const connected = state.instances.filter((row) => instanceStatus(row) === 'connected');
  const activeHost = (connected.find((row) => row.id === projectInstance) ?? connected[0])?.host;
  const refreshing = state.loading || state.discovering;

  return (
    <div {...stylex.props(styles.stack)}>
      <section
        aria-label={t('settings.gitHosts.instances', 'GitLab instances')}
        {...stylex.props(settingsRecordsCard)}
      >
        <div {...stylex.props(styles.band)}>
          <GitLabIcon aria-hidden {...stylex.props(styles.bandIcon)} />
          <h3 {...stylex.props(styles.bandTitle)}>
            {t('settings.gitHosts.instances', 'GitLab instances')}
          </h3>
          {supported && online ? (
            <div {...stylex.props(styles.bandActions)}>
              <Button
                type="button"
                variant="ghost"
                size="mini"
                icon
                aria-label={t('common.refresh', 'Refresh')}
                title={t('common.refresh', 'Refresh')}
                disabled={refreshing}
                onClick={() => {
                  void state.loadHosts({ probe: true, forceRefresh: true });
                  // Only the probed list should update saved connection states on refresh.
                  void state.scanDiscovered(false);
                }}
              >
                {refreshing ? (
                  <Spinner size="small" />
                ) : (
                  <RefreshCw {...stylex.props(styles.icon12)} />
                )}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="mini"
                icon
                aria-label={t('settings.gitHosts.addInstance', 'Add instance')}
                title={t('settings.gitHosts.addInstance', 'Add instance')}
                onClick={() => setEditorInitial(makeEmptyDraft())}
              >
                <Plus {...stylex.props(styles.icon12)} />
              </Button>
            </div>
          ) : null}
        </div>
        {!supported ? (
          <p {...stylex.props(styles.bandNote)}>
            {t(
              'settings.gitHosts.upgradeHint',
              'Update Lody on this machine to configure GitLab and self-hosted Git hosts.'
            )}
          </p>
        ) : !online ? (
          <p {...stylex.props(styles.bandNote)}>
            {t(
              'settings.gitHosts.offlineHint',
              'Bring this machine online to inspect or configure its Git host instances.'
            )}
          </p>
        ) : state.loadError ? (
          <p {...stylex.props(styles.bandNote, styles.rowError)}>{state.loadError}</p>
        ) : refreshing && state.instances.length === 0 ? (
          <p {...stylex.props(styles.bandNote)}>{t('common.loading', 'Loading...')}</p>
        ) : state.instances.length === 0 ? (
          <p {...stylex.props(styles.bandNote)}>
            {t(
              'settings.gitHosts.empty',
              'No GitLab instances configured yet. Add a self-hosted GitLab server or authenticate gitlab.com.'
            )}
          </p>
        ) : (
          <div {...stylex.props(styles.pills)}>
            {state.instances.map((row) => (
              <GitLabInstancePill
                key={row.id}
                row={row}
                state={state}
                active={activeHost?.id === row.id}
                onProjects={() => setProjectInstance(row.id)}
                onConfigure={setEditorInitial}
              />
            ))}
          </div>
        )}
      </section>

      {online && supported && activeHost && !state.loadError ? (
        <GitLabProjects key={activeHost.id} machine={machine} host={activeHost} />
      ) : null}
      {editorInitial ? (
        <GitHostEditorDialog
          initialDraft={editorInitial}
          onClose={() => setEditorInitial(null)}
          onTest={state.testDraft}
          onSave={(input, draft) => {
            const machineName = machine.name || machine.id;
            setEditorInitial(null);
            void saveForm(
              async () => {
                const result = await state.upsertHost(input);
                if (!result.ok) {
                  throw new Error([input.baseUrl, result.error].filter((line) => line).join(' · '));
                }
                toast.success(
                  t('settings.gitHosts.savedOnMachine', 'Saved on {{machine}}.', {
                    machine: machineName,
                  }),
                  { description: input.baseUrl }
                );
              },
              {
                pendingTitle: t('common.saving'),
                failureTitle: t(
                  'settings.gitHosts.saveOnMachineFailed',
                  'Could not save on {{machine}}.',
                  { machine: machineName }
                ),
                reopen: () => {
                  if (editorOpenRef.current) return false;
                  setEditorInitial(draft);
                  return true;
                },
              }
            );
          }}
        />
      ) : null}
    </div>
  );
}

export function GitLabIntegrationPanel() {
  const { t } = useTranslation();
  const localMachineId = useAtomValue(localMachineIdAtom);
  const visibleMachineIndex = useVisibleMachineMetas();
  const onlineMachineIds = useOnlineMachineIds();

  const ownMachines = useMemo(() => {
    const visible = withoutEncryptedSharedMachines(
      visibleMachineIndex.machines,
      visibleMachineIndex
    );
    return Array.from(visible.values()).sort((a, b) => {
      if (a.id === localMachineId && b.id !== localMachineId) return -1;
      if (b.id === localMachineId && a.id !== localMachineId) return 1;
      const aOnline = onlineMachineIds.has(a.id);
      const bOnline = onlineMachineIds.has(b.id);
      if (aOnline !== bOnline) return aOnline ? -1 : 1;
      return (a.name || a.id).localeCompare(b.name || b.id);
    });
  }, [localMachineId, onlineMachineIds, visibleMachineIndex]);

  const targetMachine = useAtomValue(settingsSelectedMachineIdAtom);
  const [selectedMachineId, setSelectedMachineId] = useState<MachineId | null>(targetMachine);
  const resolvedMachine = useMemo(() => {
    if (selectedMachineId) {
      const match = ownMachines.find((m) => m.id === selectedMachineId);
      if (match) return match;
    }
    return ownMachines[0] ?? null;
  }, [ownMachines, selectedMachineId]);

  const pills = useMemo<MachinePillItem[]>(
    () =>
      ownMachines.map((machine) => ({
        id: machine.id,
        label: machine.name || machine.id,
        online: onlineMachineIds.has(machine.id),
      })),
    [onlineMachineIds, ownMachines]
  );

  if (!resolvedMachine) {
    return (
      <section {...stylex.props(settingsRecordsCard)}>
        <p {...stylex.props(styles.bandNote, styles.bandNotePadded)}>
          {t(
            'settings.gitHosts.noMachines',
            'Connect a machine first to detect and configure GitLab hosts.'
          )}
        </p>
      </section>
    );
  }

  return (
    <div {...stylex.props(styles.panel)}>
      {pills.length > 1 ? (
        <MachinePills
          pills={pills}
          selectedId={resolvedMachine.id}
          onSelect={(id) => setSelectedMachineId(id as MachineId)}
        />
      ) : null}
      <MachineGitHostsSection key={resolvedMachine.id} machine={resolvedMachine} />
    </div>
  );
}
