import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import {
  CheckCircle2,
  FolderGit2,
  KeyRound,
  Pencil,
  PlugZap,
  Plus,
  Radar,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Trash2,
  XCircle,
} from 'lucide-react';
import {
  machineSupportsGitHostControl,
  normalizeUserGitHostUrl,
  type DiscoveredGitHostCandidate,
  type GitHostAuthMode,
  type GitHostConnectionTestResult,
  type GitHostUpsertInput,
  type MachineGitHostSummary,
  type MachineId,
  type MachineViewMeta,
} from '@lody/shared';
import { Badge } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
import { Checkbox } from '@lody/ui/checkbox';
import { Input } from '@lody/ui/input';
import { Select } from '@lody/ui/select';
import { Spinner } from '@lody/ui/spinner';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text as uiText } from '@lody/ui/tokens/scales.stylex';
import { Dialog } from '@/ui/dialog';
import { localMachineIdAtom } from '@/atoms/local-probe';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { invalidateGitLabMachineCache } from '@/hooks/use-gitlab-machine-repos';
import { useMachineOnlineStatus, useOnlineMachineIds } from '@/hooks/use-machine-online-status';
import { useVisibleMachineMetas } from '@/hooks/use-visible-machine-metas';
import { GitLabIcon } from '@/lib/git-host-presentation';
import { toast } from '@/lib/toast';
import { withoutEncryptedSharedMachines } from '@/lib/visible-machine-index';
import { settingsRecordsCard } from './compact-layout';
import { CollapsibleSection, Field, FormMessage } from './form-primitives';
import { MachinePills, type MachinePillItem } from './machine-pills';

const MONO = 'var(--font-mono, ui-monospace, monospace)';

const styles = stylex.create({
  panel: { display: 'flex', flexDirection: 'column', gap: space[4], minWidth: 0 },
  stack: { display: 'flex', flexDirection: 'column', gap: space[3] },
  band: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    paddingInline: space[3],
    paddingBlock: space[2],
  },
  bandIcon: { width: '14px', height: '14px', flexShrink: 0, color: colors.secondaryLabel },
  bandTitle: { margin: 0, fontSize: uiText.footnoteSize, fontWeight: 600, color: colors.label },
  bandActions: { marginInlineStart: 'auto', display: 'flex', alignItems: 'center', gap: space[1.5] },
  bandNote: {
    margin: 0,
    paddingInline: space[3],
    paddingBottom: space[3],
    fontSize: uiText.footnoteSize,
    color: colors.secondaryLabel,
  },
  bandNotePadded: { paddingTop: space[3] },
  list: { display: 'flex', flexDirection: 'column' },
  row: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: space[2],
    paddingInline: space[3],
    paddingBlock: space[2],
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: `color-mix(in oklab, transparent, ${colors.label} 6%)`,
  },
  rowMain: { display: 'flex', flexDirection: 'column', gap: space[1], flex: 1, minWidth: 0 },
  rowHead: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: space[1.5], minWidth: 0 },
  rowName: {
    fontSize: '13px',
    fontWeight: 500,
    color: colors.label,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  rowUrl: {
    fontFamily: MONO,
    fontSize: '11px',
    color: colors.secondaryLabel,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  rowMeta: {
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: space[1.5],
    fontSize: '11px',
    color: colors.secondaryLabel,
  },
  rowError: { margin: 0, fontSize: '11px', color: colors.destructive, lineHeight: 1.35 },
  rowActions: { display: 'flex', alignItems: 'center', gap: space[1], flexShrink: 0 },
  icon12: { width: '12px', height: '12px', flexShrink: 0 },
  icon14: { width: '14px', height: '14px', flexShrink: 0 },
  inlineIcon: { display: 'inline', verticalAlign: '-2px', marginInlineEnd: '4px' },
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
    fontSize: '13px',
    color: colors.label,
    cursor: 'pointer',
  },
  tokenBar: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    fontSize: '11px',
    color: colors.secondaryLabel,
  },
  testBanner: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: space[2],
    paddingInline: space[3],
    paddingBlock: space[2],
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    fontSize: '12px',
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
  dialogFooterActions: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    width: '100%',
    gap: space[2],
  },
  dialogFooterRight: { display: 'flex', alignItems: 'center', gap: space[2] },
});

type Translate = ReturnType<typeof useTranslation>['t'];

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

function discoveredProbeLabel(candidate: DiscoveredGitHostCandidate, t: Translate): string {
  switch (candidate.probeStatus) {
    case 'gitlab-ready':
      return candidate.serverVersion
        ? t('settings.gitHosts.discoveredReadyVersion', 'GitLab {{version}}', {
            version: candidate.serverVersion,
          })
        : t('settings.gitHosts.discoveredReady', 'Ready to add');
    case 'gitlab-auth-required':
      return t('settings.gitHosts.discoveredAuthRequired', 'PAT required');
    case 'tls-error':
      return t('settings.gitHosts.discoveredTlsRequired', 'Custom CA required');
    case 'unreachable':
      return t('settings.gitHosts.statusUnreachable', 'Unreachable');
    default:
      return t('settings.gitHosts.discoveredCandidate', 'Detected');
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
  draft: EditorDraft
): { ok: true; input: GitHostUpsertInput } | { ok: false; error: string } {
  const normalizedUrl = normalizeUserGitHostUrl(draft.baseUrl);
  if (!normalizedUrl) {
    return {
      ok: false,
      error: 'Enter a valid http:// or https:// GitLab URL (e.g. https://git.corp.internal).',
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

/**
 * Generation-fenced state hook for machine-local Git host RPCs.
 * Keeps load-request spinner fencing separate from hosts-version fencing so a
 * fast `discover` response never strands `loading === true`.
 */
export function useMachineGitHosts(machineId: MachineId, enabled: boolean, t: Translate) {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const [hosts, setHosts] = useState<MachineGitHostSummary[]>([]);
  const [discovered, setDiscovered] = useState<DiscoveredGitHostCandidate[]>([]);
  const [loading, setLoading] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());

  const tRef = useRef(t);
  tRef.current = t;
  const activeRef = useRef(true);
  const loadReqIdRef = useRef(0);
  const hostsVersionRef = useRef(0);
  const discoverReqIdRef = useRef(0);

  useEffect(() => {
    activeRef.current = true;
    loadReqIdRef.current += 1;
    hostsVersionRef.current += 1;
    discoverReqIdRef.current += 1;
    return () => {
      activeRef.current = false;
    };
  }, [machineId]);

  const applyHosts = useCallback((nextHosts: MachineGitHostSummary[]) => {
    hostsVersionRef.current += 1;
    setHosts(nextHosts);
  }, []);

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
      const reqId = ++loadReqIdRef.current;
      const versionAtStart = hostsVersionRef.current;
      setLoading(true);
      setLoadError(null);
      try {
        const result = await runtime.requestMachineGitHostControl(machineId, {
          action: 'list',
          ...(options?.probe ? { probe: true } : {}),
          ...(options?.forceRefresh ? { forceRefresh: true } : {}),
        });
        if (!activeRef.current || reqId !== loadReqIdRef.current) return;
        if (!result.ok) {
          setLoadError(
            result.error || tRef.current('settings.gitHosts.loadError', 'Failed to load Git hosts.')
          );
          return;
        }
        if (hostsVersionRef.current === versionAtStart) {
          applyHosts(result.hosts ?? []);
        }
      } finally {
        if (activeRef.current && reqId === loadReqIdRef.current) setLoading(false);
      }
    },
    [applyHosts, enabled, machineId, runtime]
  );

  const scanDiscovered = useCallback(async () => {
    if (!runtime || !enabled) return;
    const discoverReqId = ++discoverReqIdRef.current;
    const versionAtStart = hostsVersionRef.current;
    setDiscovering(true);
    try {
      const result = await runtime.requestMachineGitHostControl(machineId, {
        action: 'discover',
        probe: true,
      });
      if (!activeRef.current || discoverReqId !== discoverReqIdRef.current) return;
      if (!result.ok) return;
      setDiscovered(result.discovered ?? []);
      if (result.hosts && hostsVersionRef.current === versionAtStart) {
        applyHosts(result.hosts);
      }
    } finally {
      if (activeRef.current && discoverReqId === discoverReqIdRef.current) setDiscovering(false);
    }
  }, [applyHosts, enabled, machineId, runtime]);

  useEffect(() => {
    void loadHosts();
    void scanDiscovered();
  }, [loadHosts, scanDiscovered]);

  const upsertHost = useCallback(
    async (input: GitHostUpsertInput) => {
      if (!runtime) return { ok: false as const, error: 'Runtime unavailable.' };
      const result = await runtime.requestMachineGitHostControl(machineId, {
        action: 'upsert',
        input,
      });
      if (!activeRef.current) return { ok: false as const, aborted: true as const };
      if (!result.ok) return { ok: false as const, error: result.error };
      invalidateGitLabMachineCache(machineId);
      if (result.hosts) applyHosts(result.hosts);
      return { ok: true as const };
    },
    [applyHosts, machineId, runtime]
  );

  const testDraft = useCallback(
    async (input: GitHostUpsertInput) => {
      if (!runtime) return { ok: false as const, error: 'Runtime unavailable.' };
      const result = await runtime.requestMachineGitHostControl(machineId, {
        action: 'test',
        input,
      });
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
    [machineId, runtime]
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
        if ('aborted' in res && res.aborted) return;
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
        const result = await runtime.requestMachineGitHostControl(machineId, {
          action: 'test',
          instanceId: host.id,
        });
        if (!activeRef.current) return;
        if (!result.ok) {
          toast.error(
            result.error || tRef.current('settings.gitHosts.testFailed', 'Connection test failed.')
          );
          return;
        }
        if (result.hosts) applyHosts(result.hosts);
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
    [applyHosts, machineId, runtime, withBusy]
  );

  const removeRow = useCallback(
    async (host: MachineGitHostSummary) => {
      if (!runtime) return;
      await withBusy(host.id, async () => {
        const result = await runtime.requestMachineGitHostControl(machineId, {
          action: 'remove',
          instanceId: host.id,
        });
        if (!activeRef.current) return;
        if (!result.ok) {
          toast.error(
            result.error ||
              tRef.current('settings.gitHosts.removeFailed', 'Failed to remove Git host.')
          );
          return;
        }
        invalidateGitLabMachineCache(machineId);
        if (result.hosts) applyHosts(result.hosts);
        toast.success(
          tRef.current('settings.gitHosts.removed', 'Removed {{host}}', {
            host: host.displayName ?? host.baseUrl,
          })
        );
      });
    },
    [applyHosts, machineId, runtime, withBusy]
  );

  const unconfiguredCandidates = useMemo(() => {
    const manualIds = new Set(hosts.filter((h) => h.source === 'manual').map((h) => h.id));
    return discovered.filter((item) => !manualIds.has(item.id));
  }, [discovered, hosts]);

  return {
    hosts,
    unconfiguredCandidates,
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
    input: GitHostUpsertInput
  ) => Promise<
    { ok: true; testResult: GitHostConnectionTestResult } | { ok: false; error?: string; aborted?: true }
  >;
  onSave: (
    input: GitHostUpsertInput
  ) => Promise<{ ok: true } | { ok: false; error?: string; aborted?: true }>;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<EditorDraft>(initialDraft);
  const [formError, setFormError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<GitHostConnectionTestResult | null>(null);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);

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
  const busy = testing || saving;
  const isEdit = draft.mode.kind === 'edit';
  const hasExistingToken = draft.mode.kind === 'edit' && draft.mode.hasExistingToken;
  const advancedCount =
    (draft.sshHostsRaw.trim() ? 1 : 0) +
    (draft.caFile.trim() ? 1 : 0) +
    (draft.insecureSkipVerify ? 1 : 0);

  const handleTest = async () => {
    const reqId = ++testReqIdRef.current;
    setFormError(null);
    setTestResult(null);
    const built = draftToInput(draft);
    if (!built.ok) {
      setFormError(built.error);
      return;
    }
    setTesting(true);
    try {
      const res = await onTest(built.input);
      if (!mountedRef.current || reqId !== testReqIdRef.current) return;
      if ('aborted' in res && res.aborted) return;
      if (!res.ok) {
        setFormError(res.error || t('settings.gitHosts.testFailed', 'Connection test failed.'));
        return;
      }
      setTestResult(res.testResult);
    } finally {
      if (mountedRef.current && reqId === testReqIdRef.current) setTesting(false);
    }
  };

  const handleSave = async () => {
    setFormError(null);
    const built = draftToInput(draft);
    if (!built.ok) {
      setFormError(built.error);
      return;
    }
    setSaving(true);
    try {
      const res = await onSave(built.input);
      if (!mountedRef.current) return;
      if ('aborted' in res && res.aborted) return;
      if (!res.ok) {
        setFormError(res.error || t('settings.gitHosts.saveFailed', 'Failed to save Git host.'));
        return;
      }
      onClose();
      toast.success(t('settings.gitHosts.saved', 'Git host saved on this machine.'));
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <Dialog.Content style={{ width: 'min(540px, 94dvw)', maxWidth: 'none' }}>
        <Dialog.Header>
          <Dialog.Title>
            {isEdit
              ? t('settings.gitHosts.editTitle', 'Edit GitLab host')
              : t('settings.gitHosts.addTitle', 'Add self-hosted GitLab')}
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
            void handleSave();
          }}
        >
          <div {...stylex.props(styles.dialogBody)}>
            {draft.calloutHint ? <FormMessage tone="warning">{draft.calloutHint}</FormMessage> : null}
            {formError ? <FormMessage tone="error">{formError}</FormMessage> : null}

            {testResult ? (
              <div
                role="status"
                {...stylex.props(styles.testBanner, testResult.ok ? styles.testOk : styles.testFail)}
              >
                {testResult.ok ? (
                  <CheckCircle2 {...stylex.props(styles.icon14)} />
                ) : (
                  <XCircle {...stylex.props(styles.icon14)} />
                )}
                <span>
                  {testResult.ok
                    ? t('settings.gitHosts.testOkDetail', 'Connected{{account}}{{version}} ({{api}}).', {
                        account: testResult.account ? ` as @${testResult.account}` : '',
                        version: testResult.serverVersion ? ` · GitLab ${testResult.serverVersion}` : '',
                        api: testResult.graphqlSupported === false ? 'REST v4' : 'GraphQL',
                      })
                    : (testResult.error ??
                      t('settings.gitHosts.testFailed', 'Connection test failed.'))}
                </span>
              </div>
            ) : null}

            <Field
              label={t('settings.gitHosts.urlLabel', 'GitLab URL')}
              hint={t(
                'settings.gitHosts.urlHint',
                'Supports custom ports and relative subpaths, e.g. https://git.corp.internal or https://corp.com/gitlab.'
              )}
            >
              <Input
                value={draft.baseUrl}
                disabled={isEdit}
                placeholder="https://git.corp.internal"
                onChange={(e) => patchDraft({ baseUrl: e.target.value })}
              />
            </Field>

            <Field label={t('settings.gitHosts.nameLabel', 'Display name (optional)')}>
              <Input
                value={draft.displayName}
                placeholder={t('settings.gitHosts.namePlaceholder', 'Company GitLab')}
                onChange={(e) => patchDraft({ displayName: e.target.value })}
              />
            </Field>

            <Field
              label={t('settings.gitHosts.authModeField', 'Authentication mode')}
              hint={t(
                'settings.gitHosts.authModeHint',
                'Auto checks stored PAT, environment variable, then local glab CLI configuration.'
              )}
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
                {hasExistingToken ? (
                  <div {...stylex.props(styles.tokenBar)}>
                    <span>
                      {draft.tokenAction.kind === 'clear'
                        ? t('settings.gitHosts.tokenWillClear', 'Stored token will be cleared on save.')
                        : t('settings.gitHosts.tokenStored', 'A token is currently stored on this machine.')}
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="mini"
                      onClick={() =>
                        patchDraft({
                          tokenAction:
                            draft.tokenAction.kind === 'clear' ? { kind: 'keep' } : { kind: 'clear' },
                        })
                      }
                    >
                      {draft.tokenAction.kind === 'clear'
                        ? t('settings.gitHosts.undoClearToken', 'Keep token')
                        : t('settings.gitHosts.clearToken', 'Clear stored token')}
                    </Button>
                  </div>
                ) : null}
              </Field>
            ) : null}

            {draft.authMode === 'auto' || draft.authMode === 'env' ? (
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
            ) : null}

            <CollapsibleSection
              title={t('settings.gitHosts.advancedTitle', 'Advanced (SSH aliases & TLS)')}
              count={advancedCount}
              defaultOpen={advancedCount > 0 || Boolean(draft.calloutHint)}
            >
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
                  onCheckedChange={(checked) => patchDraft({ insecureSkipVerify: Boolean(checked) })}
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
                disabled={busy}
                onClick={() => void handleTest()}
              >
                {testing ? <Spinner size="small" /> : <PlugZap {...stylex.props(styles.icon12)} />}
                {t('settings.gitHosts.test', 'Test connection')}
              </Button>
              <div {...stylex.props(styles.dialogFooterRight)}>
                <Button type="button" variant="ghost" size="small" disabled={busy} onClick={onClose}>
                  {t('common.cancel', 'Cancel')}
                </Button>
                <Button type="submit" variant="primary" size="small" disabled={busy}>
                  {saving ? <Spinner size="small" /> : null}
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

function MachineGitHostsSection({ machine }: { machine: MachineViewMeta }) {
  const { t } = useTranslation();
  const online = useMachineOnlineStatus(machine.id) === 'online';
  const supported = machineSupportsGitHostControl(machine);
  const state = useMachineGitHosts(machine.id, supported && online, t);
  const [editorInitial, setEditorInitial] = useState<EditorDraft | null>(null);

  const handleAddCandidate = (candidate: DiscoveredGitHostCandidate) => {
    if (candidate.probeStatus === 'gitlab-ready' && candidate.hasCredential) {
      void state.quickAddCandidate(candidate);
      return;
    }
    setEditorInitial(makeDraftFromDiscovered(candidate, t));
  };

  return (
    <div {...stylex.props(styles.stack)}>
      {supported && online ? (
        <section
          aria-label={t('settings.gitHosts.discoveredTitle', 'Detected GitLab hosts')}
          {...stylex.props(settingsRecordsCard)}
        >
          <div {...stylex.props(styles.band)}>
            <Radar aria-hidden {...stylex.props(styles.bandIcon)} />
            <h3 {...stylex.props(styles.bandTitle)}>
              {t('settings.gitHosts.discoveredTitle', 'Detected on this machine')}
            </h3>
            <div {...stylex.props(styles.bandActions)}>
              <Button
                type="button"
                variant="ghost"
                size="mini"
                disabled={state.discovering}
                onClick={() => void state.scanDiscovered()}
              >
                {state.discovering ? (
                  <Spinner size="small" />
                ) : (
                  <RefreshCw {...stylex.props(styles.icon12)} />
                )}
                {t('settings.gitHosts.scan', 'Scan')}
              </Button>
            </div>
          </div>

          {state.discovering && state.unconfiguredCandidates.length === 0 ? (
            <p {...stylex.props(styles.bandNote)}>
              {t(
                'settings.gitHosts.scanning',
                'Scanning local projects, glab CLI, SSH config, and environment…'
              )}
            </p>
          ) : state.unconfiguredCandidates.length === 0 ? (
            <p {...stylex.props(styles.bandNote)}>
              {t(
                'settings.gitHosts.discoveredEmpty',
                'No unconfigured self-hosted GitLab servers were detected on this machine.'
              )}
            </p>
          ) : (
            <div {...stylex.props(styles.list)}>
              {state.unconfiguredCandidates.map((candidate) => {
                const isAdding = state.busyIds.has(candidate.id);
                return (
                  <div key={candidate.id} {...stylex.props(styles.row)}>
                    <div {...stylex.props(styles.rowMain)}>
                      <div {...stylex.props(styles.rowHead)}>
                        <span {...stylex.props(styles.rowName)}>
                          {candidate.displayName ?? candidate.baseUrl}
                        </span>
                        <Badge>{discoveredProbeLabel(candidate, t)}</Badge>
                        {candidate.sources.includes('glab') ? (
                          <Badge icon={<Terminal {...stylex.props(styles.icon12)} />}>
                            {t('settings.gitHosts.sourceCli', 'glab CLI')}
                          </Badge>
                        ) : null}
                        {candidate.sources.includes('env') ? (
                          <Badge>{t('settings.gitHosts.sourceEnv', 'GITLAB_HOST')}</Badge>
                        ) : null}
                      </div>
                      <span {...stylex.props(styles.rowUrl)}>{candidate.baseUrl}</span>
                      <div {...stylex.props(styles.rowMeta)}>
                        {candidate.account ? <span>@{candidate.account}</span> : null}
                        {candidate.projectNames.length > 0 ? (
                          <span>
                            <FolderGit2 aria-hidden {...stylex.props(styles.icon12, styles.inlineIcon)} />
                            {t('settings.gitHosts.fromProjects', 'Projects: {{projects}}', {
                              projects: candidate.projectNames.slice(0, 3).join(', '),
                            })}
                          </span>
                        ) : null}
                        {candidate.sshHosts.length > 0 ? (
                          <span>SSH: {candidate.sshHosts.join(', ')}</span>
                        ) : null}
                      </div>
                    </div>
                    <div {...stylex.props(styles.rowActions)}>
                      <Button
                        type="button"
                        variant="secondary"
                        size="mini"
                        disabled={isAdding}
                        onClick={() => handleAddCandidate(candidate)}
                      >
                        {isAdding ? <Spinner size="small" /> : <Plus {...stylex.props(styles.icon12)} />}
                        {t('settings.gitHosts.addDetected', 'Add')}
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      ) : null}

      <section
        aria-label={t('settings.gitHosts.title', 'Git hosts (GitLab & self-hosted)')}
        {...stylex.props(settingsRecordsCard)}
      >
        <div {...stylex.props(styles.band)}>
          <GitLabIcon aria-hidden {...stylex.props(styles.bandIcon)} />
          <h3 {...stylex.props(styles.bandTitle)}>
            {t('settings.gitHosts.configuredTitle', 'GitLab hosts')}
          </h3>
          {supported && online ? (
            <div {...stylex.props(styles.bandActions)}>
              <Button
                type="button"
                variant="ghost"
                size="mini"
                disabled={state.loading}
                onClick={() => void state.loadHosts({ probe: true, forceRefresh: true })}
              >
                {state.loading ? (
                  <Spinner size="small" />
                ) : (
                  <RefreshCw {...stylex.props(styles.icon12)} />
                )}
                {t('settings.gitHosts.checkAll', 'Check')}
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="mini"
                onClick={() => setEditorInitial(makeEmptyDraft())}
              >
                <Plus {...stylex.props(styles.icon12)} />
                {t('settings.gitHosts.add', 'Add GitLab host')}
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
        ) : state.loading && state.hosts.length === 0 ? (
          <p {...stylex.props(styles.bandNote)}>{t('common.loading', 'Loading...')}</p>
        ) : state.hosts.length === 0 ? (
          <p {...stylex.props(styles.bandNote)}>
            {t(
              'settings.gitHosts.empty',
              'No GitLab instances configured yet. Add a self-hosted GitLab server or authenticate gitlab.com.'
            )}
          </p>
        ) : (
          <div {...stylex.props(styles.list)}>
            {state.hosts.map((host) => {
              const isBusy = state.busyIds.has(host.id);
              return (
                <div key={host.id} {...stylex.props(styles.row)}>
                  <div {...stylex.props(styles.rowMain)}>
                    <div {...stylex.props(styles.rowHead)}>
                      <span {...stylex.props(styles.rowName)}>
                        {host.displayName ?? host.baseUrl}
                      </span>
                      <Badge>{statusBadgeLabel(host.status, t)}</Badge>
                      <Badge>{sourceBadgeLabel(host.source, t)}</Badge>
                      {host.hasToken ? (
                        <Badge icon={<KeyRound {...stylex.props(styles.icon12)} />}>
                          {t('settings.gitHosts.patSaved', 'PAT')}
                        </Badge>
                      ) : null}
                      {host.tls?.caFile ? (
                        <Badge icon={<ShieldCheck {...stylex.props(styles.icon12)} />}>
                          {t('settings.gitHosts.customCa', 'Custom CA')}
                        </Badge>
                      ) : null}
                      {host.tls?.insecureSkipVerify ? (
                        <Badge icon={<ShieldAlert {...stylex.props(styles.icon12)} />}>
                          {t('settings.gitHosts.insecureTls', 'TLS unverified')}
                        </Badge>
                      ) : null}
                    </div>
                    <span {...stylex.props(styles.rowUrl)}>{host.baseUrl}</span>
                    <div {...stylex.props(styles.rowMeta)}>
                      <span>
                        {t('settings.gitHosts.authModeLabel', 'Auth: {{mode}}', {
                          mode: host.authMode,
                        })}
                      </span>
                      {host.account ? <span>@{host.account}</span> : null}
                      {host.serverVersion ? <span>GitLab {host.serverVersion}</span> : null}
                      {host.sshHosts?.length ? <span>SSH: {host.sshHosts.join(', ')}</span> : null}
                    </div>
                    {host.lastError ? (
                      <p {...stylex.props(styles.rowError)}>{host.lastError}</p>
                    ) : null}
                  </div>
                  <div {...stylex.props(styles.rowActions)}>
                    <Button
                      type="button"
                      variant="ghost"
                      size="mini"
                      disabled={isBusy}
                      aria-label={t('settings.gitHosts.test', 'Test connection')}
                      onClick={() => void state.testRow(host)}
                    >
                      {isBusy ? (
                        <Spinner size="small" />
                      ) : (
                        <PlugZap {...stylex.props(styles.icon12)} />
                      )}
                      {t('settings.gitHosts.testShort', 'Test')}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="mini"
                      icon
                      disabled={isBusy}
                      aria-label={t('common.edit', 'Edit')}
                      onClick={() => setEditorInitial(makeDraftFromHost(host))}
                    >
                      <Pencil {...stylex.props(styles.icon12)} />
                    </Button>
                    {host.source === 'manual' ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="mini"
                        icon
                        disabled={isBusy}
                        aria-label={t('common.remove', 'Remove')}
                        onClick={() => void state.removeRow(host)}
                      >
                        <Trash2 {...stylex.props(styles.icon12)} />
                      </Button>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {editorInitial ? (
        <GitHostEditorDialog
          initialDraft={editorInitial}
          onClose={() => setEditorInitial(null)}
          onTest={state.testDraft}
          onSave={state.upsertHost}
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

  const [selectedMachineId, setSelectedMachineId] = useState<MachineId | null>(null);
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
