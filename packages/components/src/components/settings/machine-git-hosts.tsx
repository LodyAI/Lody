import { useCallback, useEffect, useMemo, useState } from 'react';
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
  panel: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[4],
    minWidth: 0,
  },
  wrapper: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
  },
  wrapperInset: {
    paddingInline: space[4],
  },
  band: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    paddingInline: space[3],
    paddingBlock: space[2],
  },
  bandIcon: {
    width: '14px',
    height: '14px',
    flexShrink: 0,
    color: colors.secondaryLabel,
  },
  bandTitle: {
    margin: 0,
    fontSize: uiText.footnoteSize,
    fontWeight: 600,
    color: colors.label,
  },
  bandActions: {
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
  list: {
    display: 'flex',
    flexDirection: 'column',
  },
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
  rowMain: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
    flex: 1,
    minWidth: 0,
  },
  rowHead: {
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: space[1.5],
    minWidth: 0,
  },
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
  rowError: {
    margin: 0,
    fontSize: '11px',
    color: colors.destructive,
    lineHeight: 1.35,
  },
  rowActions: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1],
    flexShrink: 0,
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
  dialogFooterRight: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
  },
});

function statusBadgeLabel(
  status: MachineGitHostSummary['status'],
  t: ReturnType<typeof useTranslation>['t']
): string {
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

function sourceBadgeLabel(
  source: MachineGitHostSummary['source'],
  t: ReturnType<typeof useTranslation>['t']
): string {
  switch (source) {
    case 'manual':
      return t('settings.gitHosts.sourceManual', 'Configured');
    case 'cli':
      return t('settings.gitHosts.sourceCli', 'glab CLI');
    default:
      return t('settings.gitHosts.sourceBuiltin', 'Built-in');
  }
}

function discoveredProbeLabel(
  candidate: DiscoveredGitHostCandidate,
  t: ReturnType<typeof useTranslation>['t']
): string {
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

type EditorDraft = {
  editingId?: string;
  baseUrl: string;
  displayName: string;
  authMode: GitHostAuthMode;
  token: string;
  clearToken: boolean;
  hasExistingToken: boolean;
  envVar: string;
  sshHostsRaw: string;
  caFile: string;
  insecureSkipVerify: boolean;
  calloutHint?: string;
};

function makeEmptyDraft(initialUrl = ''): EditorDraft {
  return {
    baseUrl: initialUrl,
    displayName: '',
    authMode: 'auto',
    token: '',
    clearToken: false,
    hasExistingToken: false,
    envVar: '',
    sshHostsRaw: '',
    caFile: '',
    insecureSkipVerify: false,
  };
}

function makeDraftFromHost(host: MachineGitHostSummary): EditorDraft {
  return {
    editingId: host.id,
    baseUrl: host.baseUrl,
    displayName: host.displayName ?? '',
    authMode: host.authMode,
    token: '',
    clearToken: false,
    hasExistingToken: host.hasToken,
    envVar: host.envVar ?? '',
    sshHostsRaw: (host.sshHosts ?? []).join(', '),
    caFile: host.tls?.caFile ?? '',
    insecureSkipVerify: Boolean(host.tls?.insecureSkipVerify),
  };
}

function makeDraftFromDiscovered(
  candidate: DiscoveredGitHostCandidate,
  t: ReturnType<typeof useTranslation>['t']
): EditorDraft {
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
    baseUrl: candidate.baseUrl,
    displayName: candidate.displayName ?? '',
    authMode: candidate.probeStatus === 'gitlab-auth-required' ? 'pat' : 'auto',
    token: '',
    clearToken: false,
    hasExistingToken: false,
    envVar: '',
    sshHostsRaw: candidate.sshHosts.join(', '),
    caFile: '',
    insecureSkipVerify: false,
    ...(calloutHint ? { calloutHint } : {}),
  };
}

function draftToInput(draft: EditorDraft): { input?: GitHostUpsertInput; error?: string } {
  const normalizedUrl = normalizeUserGitHostUrl(draft.baseUrl);
  if (!normalizedUrl) {
    return {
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
  const trimmedToken = draft.token.trim();
  const token = draft.clearToken ? null : trimmedToken ? trimmedToken : undefined;
  return {
    input: {
      ...(draft.editingId ? { id: draft.editingId } : {}),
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

type MachineGitHostsSectionProps = {
  machine: MachineViewMeta;
  readOnly?: boolean;
  flush?: boolean;
  initialAddUrl?: string;
};

export function MachineGitHostsSection({
  machine,
  readOnly = false,
  flush = false,
  initialAddUrl,
}: MachineGitHostsSectionProps) {
  const { t } = useTranslation();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const online = useMachineOnlineStatus(machine.id) === 'online';
  const supported = machineSupportsGitHostControl(machine);

  const [hosts, setHosts] = useState<MachineGitHostSummary[]>([]);
  const [discovered, setDiscovered] = useState<DiscoveredGitHostCandidate[]>([]);
  const [loading, setLoading] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [addingCandidateId, setAddingCandidateId] = useState<string | null>(null);
  const [probingId, setProbingId] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [editorDraft, setEditorDraft] = useState<EditorDraft | null>(() =>
    initialAddUrl ? makeEmptyDraft(initialAddUrl) : null
  );
  const [formError, setFormError] = useState<string | null>(null);
  const [testingDraft, setTestingDraft] = useState(false);
  const [savingDraft, setSavingDraft] = useState(false);
  const [draftTestResult, setDraftTestResult] = useState<GitHostConnectionTestResult | null>(null);

  const loadHosts = useCallback(
    async (options?: { probe?: boolean; forceRefresh?: boolean }) => {
      if (!runtime || !supported || !online || readOnly) return;
      setLoading(true);
      setLoadError(null);
      try {
        const result = await runtime.requestMachineGitHostControl(machine.id, {
          action: 'list',
          ...(options?.probe ? { probe: true } : {}),
          ...(options?.forceRefresh ? { forceRefresh: true } : {}),
        });
        if (!result.ok) {
          setLoadError(
            result.error ?? t('settings.gitHosts.loadError', 'Failed to load Git hosts.')
          );
          return;
        }
        setHosts(result.hosts ?? []);
      } finally {
        setLoading(false);
      }
    },
    [machine.id, online, readOnly, runtime, supported, t]
  );

  const scanDiscovered = useCallback(async () => {
    if (!runtime || !supported || !online || readOnly) return;
    setDiscovering(true);
    try {
      const result = await runtime.requestMachineGitHostControl(machine.id, {
        action: 'discover',
        probe: true,
      });
      if (!result.ok) return;
      setDiscovered(result.discovered ?? []);
      if (result.hosts) setHosts(result.hosts);
    } finally {
      setDiscovering(false);
    }
  }, [machine.id, online, readOnly, runtime, supported]);

  useEffect(() => {
    void loadHosts();
    void scanDiscovered();
  }, [loadHosts, scanDiscovered]);

  if (readOnly) {
    return null;
  }

  const unconfiguredCandidates = discovered.filter((item) => !item.alreadyConfigured);

  const handleQuickAddCandidate = async (candidate: DiscoveredGitHostCandidate) => {
    if (!runtime) return;
    if (candidate.probeStatus === 'gitlab-ready' && candidate.hasCredential) {
      setAddingCandidateId(candidate.id);
      try {
        const result = await runtime.requestMachineGitHostControl(machine.id, {
          action: 'upsert',
          input: {
            kind: 'gitlab',
            baseUrl: candidate.baseUrl,
            ...(candidate.displayName ? { displayName: candidate.displayName } : {}),
            ...(candidate.sshHosts.length > 0 ? { sshHosts: candidate.sshHosts } : {}),
            authMode: 'auto',
          },
        });
        if (!result.ok) {
          toast.error(result.error ?? t('settings.gitHosts.saveFailed', 'Failed to save Git host.'));
          return;
        }
        if (result.hosts) setHosts(result.hosts);
        setDiscovered((prev) =>
          prev.map((item) =>
            item.id === candidate.id ? { ...item, alreadyConfigured: true } : item
          )
        );
        toast.success(t('settings.gitHosts.saved', 'Git host saved on this machine.'));
      } finally {
        setAddingCandidateId(null);
      }
      return;
    }

    setFormError(null);
    setDraftTestResult(null);
    setEditorDraft(makeDraftFromDiscovered(candidate, t));
  };

  const handleTestRow = async (host: MachineGitHostSummary) => {
    if (!runtime) return;
    setProbingId(host.id);
    try {
      const result = await runtime.requestMachineGitHostControl(machine.id, {
        action: 'test',
        instanceId: host.id,
      });
      if (!result.ok) {
        toast.error(result.error ?? t('settings.gitHosts.testFailed', 'Connection test failed.'));
        return;
      }
      if (result.hosts) setHosts(result.hosts);
      if (result.testResult?.ok) {
        toast.success(
          t('settings.gitHosts.testSuccess', 'Connected to {{host}}', {
            host: host.displayName ?? host.baseUrl,
          })
        );
      } else {
        toast.error(
          result.testResult?.error ?? t('settings.gitHosts.testFailed', 'Connection test failed.')
        );
      }
    } finally {
      setProbingId(null);
    }
  };

  const handleRemoveRow = async (host: MachineGitHostSummary) => {
    if (!runtime) return;
    setRemovingId(host.id);
    try {
      const result = await runtime.requestMachineGitHostControl(machine.id, {
        action: 'remove',
        instanceId: host.id,
      });
      if (!result.ok) {
        toast.error(
          result.error ?? t('settings.gitHosts.removeFailed', 'Failed to remove Git host.')
        );
        return;
      }
      if (result.hosts) setHosts(result.hosts);
      setDiscovered((prev) =>
        prev.map((item) => (item.id === host.id ? { ...item, alreadyConfigured: false } : item))
      );
      toast.success(
        t('settings.gitHosts.removed', 'Removed {{host}}', {
          host: host.displayName ?? host.baseUrl,
        })
      );
    } finally {
      setRemovingId(null);
    }
  };

  const handleTestDraft = async () => {
    if (!runtime || !editorDraft) return;
    setFormError(null);
    setDraftTestResult(null);
    const built = draftToInput(editorDraft);
    if (!built.input) {
      setFormError(built.error ?? 'Invalid configuration.');
      return;
    }
    setTestingDraft(true);
    try {
      const result = await runtime.requestMachineGitHostControl(machine.id, {
        action: 'test',
        input: built.input,
      });
      if (!result.ok || !result.testResult) {
        setFormError(result.error ?? t('settings.gitHosts.testFailed', 'Connection test failed.'));
        return;
      }
      setDraftTestResult(result.testResult);
    } finally {
      setTestingDraft(false);
    }
  };

  const handleSaveDraft = async () => {
    if (!runtime || !editorDraft) return;
    setFormError(null);
    const built = draftToInput(editorDraft);
    if (!built.input) {
      setFormError(built.error ?? 'Invalid configuration.');
      return;
    }
    setSavingDraft(true);
    try {
      const result = await runtime.requestMachineGitHostControl(machine.id, {
        action: 'upsert',
        input: built.input,
      });
      if (!result.ok) {
        setFormError(result.error ?? t('settings.gitHosts.saveFailed', 'Failed to save Git host.'));
        return;
      }
      if (result.hosts) setHosts(result.hosts);
      if (result.host) {
        const savedId = result.host.id;
        setDiscovered((prev) =>
          prev.map((item) => (item.id === savedId ? { ...item, alreadyConfigured: true } : item))
        );
      }
      setEditorDraft(null);
      setDraftTestResult(null);
      toast.success(t('settings.gitHosts.saved', 'Git host saved on this machine.'));
    } finally {
      setSavingDraft(false);
    }
  };

  const openNewDialog = () => {
    setFormError(null);
    setDraftTestResult(null);
    setEditorDraft(makeEmptyDraft());
  };

  const openEditDialog = (host: MachineGitHostSummary) => {
    setFormError(null);
    setDraftTestResult(null);
    setEditorDraft(makeDraftFromHost(host));
  };

  const advancedCount = editorDraft
    ? (editorDraft.sshHostsRaw.trim() ? 1 : 0) +
      (editorDraft.caFile.trim() ? 1 : 0) +
      (editorDraft.insecureSkipVerify ? 1 : 0)
    : 0;

  return (
    <div {...stylex.props(styles.wrapper, !flush && styles.wrapperInset)}>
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
                disabled={discovering}
                onClick={() => void scanDiscovered()}
              >
                {discovering ? (
                  <Spinner size="small" />
                ) : (
                  <RefreshCw {...stylex.props(styles.icon12)} />
                )}
                {t('settings.gitHosts.scan', 'Scan')}
              </Button>
            </div>
          </div>

          {discovering && unconfiguredCandidates.length === 0 ? (
            <p {...stylex.props(styles.bandNote)}>
              {t(
                'settings.gitHosts.scanning',
                'Scanning local projects, glab CLI, SSH config, and environment…'
              )}
            </p>
          ) : unconfiguredCandidates.length === 0 ? (
            <p {...stylex.props(styles.bandNote)}>
              {t(
                'settings.gitHosts.discoveredEmpty',
                'No unconfigured self-hosted GitLab servers were detected on this machine.'
              )}
            </p>
          ) : (
            <div {...stylex.props(styles.list)}>
              {unconfiguredCandidates.map((candidate) => {
                const isAdding = addingCandidateId === candidate.id;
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
                            <FolderGit2
                              aria-hidden
                              {...stylex.props(styles.icon12)}
                              style={{ display: 'inline', verticalAlign: '-2px', marginRight: 4 }}
                            />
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
                        onClick={() => void handleQuickAddCandidate(candidate)}
                      >
                        {isAdding ? (
                          <Spinner size="small" />
                        ) : (
                          <Plus {...stylex.props(styles.icon12)} />
                        )}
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
                disabled={loading}
                onClick={() => void loadHosts({ probe: true, forceRefresh: true })}
              >
                {loading ? <Spinner size="small" /> : <RefreshCw {...stylex.props(styles.icon12)} />}
                {t('settings.gitHosts.checkAll', 'Check')}
              </Button>
              <Button type="button" variant="secondary" size="mini" onClick={openNewDialog}>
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
        ) : loadError ? (
          <p {...stylex.props(styles.bandNote, styles.rowError)}>{loadError}</p>
        ) : loading && hosts.length === 0 ? (
          <p {...stylex.props(styles.bandNote)}>{t('common.loading', 'Loading...')}</p>
        ) : hosts.length === 0 ? (
          <p {...stylex.props(styles.bandNote)}>
            {t(
              'settings.gitHosts.empty',
              'No GitLab instances configured yet. Add a self-hosted GitLab server or authenticate gitlab.com.'
            )}
          </p>
        ) : (
          <div {...stylex.props(styles.list)}>
            {hosts.map((host) => {
              const isBusy = probingId === host.id || removingId === host.id;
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
                      {host.sshHosts?.length ? (
                        <span>SSH: {host.sshHosts.join(', ')}</span>
                      ) : null}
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
                      onClick={() => void handleTestRow(host)}
                    >
                      {probingId === host.id ? (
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
                      onClick={() => openEditDialog(host)}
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
                        onClick={() => void handleRemoveRow(host)}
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

      {editorDraft ? (
        <Dialog.Root
          open
          onOpenChange={(open) => {
            if (!open && !savingDraft && !testingDraft) {
              setEditorDraft(null);
              setDraftTestResult(null);
              setFormError(null);
            }
          }}
        >
          <Dialog.Content style={{ width: 'min(540px, 94dvw)', maxWidth: 'none' }}>
            <Dialog.Header>
              <Dialog.Title>
                {editorDraft.editingId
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
                void handleSaveDraft();
              }}
            >
              <div {...stylex.props(styles.dialogBody)}>
                {editorDraft.calloutHint ? (
                  <FormMessage tone="warning">{editorDraft.calloutHint}</FormMessage>
                ) : null}
                {formError ? <FormMessage tone="error">{formError}</FormMessage> : null}

                {draftTestResult ? (
                  <div
                    role="status"
                    {...stylex.props(
                      styles.testBanner,
                      draftTestResult.ok ? styles.testOk : styles.testFail
                    )}
                  >
                    {draftTestResult.ok ? (
                      <CheckCircle2 {...stylex.props(styles.icon14)} />
                    ) : (
                      <XCircle {...stylex.props(styles.icon14)} />
                    )}
                    <span>
                      {draftTestResult.ok
                        ? t(
                            'settings.gitHosts.testOkDetail',
                            'Connected{{account}}{{version}} ({{api}}).',
                            {
                              account: draftTestResult.account
                                ? ` as @${draftTestResult.account}`
                                : '',
                              version: draftTestResult.serverVersion
                                ? ` · GitLab ${draftTestResult.serverVersion}`
                                : '',
                              api:
                                draftTestResult.graphqlSupported === false ? 'REST v4' : 'GraphQL',
                            }
                          )
                        : (draftTestResult.error ??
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
                    value={editorDraft.baseUrl}
                    disabled={Boolean(editorDraft.editingId)}
                    placeholder="https://git.corp.internal"
                    onChange={(event) =>
                      setEditorDraft((prev) =>
                        prev ? { ...prev, baseUrl: event.target.value } : prev
                      )
                    }
                  />
                </Field>

                <Field label={t('settings.gitHosts.nameLabel', 'Display name (optional)')}>
                  <Input
                    value={editorDraft.displayName}
                    placeholder={t('settings.gitHosts.namePlaceholder', 'Company GitLab')}
                    onChange={(event) =>
                      setEditorDraft((prev) =>
                        prev ? { ...prev, displayName: event.target.value } : prev
                      )
                    }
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
                    value={editorDraft.authMode}
                    onValueChange={(value) => {
                      if (!value) return;
                      setEditorDraft((prev) =>
                        prev ? { ...prev, authMode: value as GitHostAuthMode } : prev
                      );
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

                {editorDraft.authMode === 'auto' || editorDraft.authMode === 'pat' ? (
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
                      value={editorDraft.token}
                      placeholder={
                        editorDraft.hasExistingToken && !editorDraft.clearToken
                          ? t(
                              'settings.gitHosts.tokenKeepPlaceholder',
                              '•••••••• (leave blank to keep stored token)'
                            )
                          : 'glpat-...'
                      }
                      onChange={(event) =>
                        setEditorDraft((prev) =>
                          prev ? { ...prev, token: event.target.value, clearToken: false } : prev
                        )
                      }
                    />
                    {editorDraft.hasExistingToken ? (
                      <div {...stylex.props(styles.tokenBar)}>
                        <span>
                          {editorDraft.clearToken
                            ? t(
                                'settings.gitHosts.tokenWillClear',
                                'Stored token will be cleared on save.'
                              )
                            : t(
                                'settings.gitHosts.tokenStored',
                                'A token is currently stored on this machine.'
                              )}
                        </span>
                        <Button
                          type="button"
                          variant="ghost"
                          size="mini"
                          onClick={() =>
                            setEditorDraft((prev) =>
                              prev ? { ...prev, clearToken: !prev.clearToken, token: '' } : prev
                            )
                          }
                        >
                          {editorDraft.clearToken
                            ? t('settings.gitHosts.undoClearToken', 'Keep token')
                            : t('settings.gitHosts.clearToken', 'Clear stored token')}
                        </Button>
                      </div>
                    ) : null}
                  </Field>
                ) : null}

                {editorDraft.authMode === 'auto' || editorDraft.authMode === 'env' ? (
                  <Field
                    label={t('settings.gitHosts.envVarLabel', 'Custom env var (optional)')}
                    hint={t(
                      'settings.gitHosts.envVarHint',
                      'Defaults to GITLAB_TOKEN / GL_TOKEN when GITLAB_HOST matches.'
                    )}
                  >
                    <Input
                      value={editorDraft.envVar}
                      placeholder="CORP_GITLAB_TOKEN"
                      onChange={(event) =>
                        setEditorDraft((prev) =>
                          prev ? { ...prev, envVar: event.target.value } : prev
                        )
                      }
                    />
                  </Field>
                ) : null}

                <CollapsibleSection
                  title={t('settings.gitHosts.advancedTitle', 'Advanced (SSH aliases & TLS)')}
                  count={advancedCount}
                  defaultOpen={advancedCount > 0 || Boolean(editorDraft.calloutHint)}
                >
                  <Field
                    label={t('settings.gitHosts.sshHostsLabel', 'SSH host aliases')}
                    hint={t(
                      'settings.gitHosts.sshHostsHint',
                      'Comma-separated SSH hostnames or ~/.ssh/config aliases that map to this instance (e.g. git-ssh.corp.internal, corp-gl).'
                    )}
                  >
                    <Input
                      value={editorDraft.sshHostsRaw}
                      placeholder="git-ssh.corp.internal, gitlab-corp"
                      onChange={(event) =>
                        setEditorDraft((prev) =>
                          prev ? { ...prev, sshHostsRaw: event.target.value } : prev
                        )
                      }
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
                      value={editorDraft.caFile}
                      placeholder="/etc/ssl/certs/corp-root-ca.pem"
                      onChange={(event) =>
                        setEditorDraft((prev) =>
                          prev ? { ...prev, caFile: event.target.value } : prev
                        )
                      }
                    />
                  </Field>

                  <label {...stylex.props(styles.checkboxRow)}>
                    <Checkbox
                      checked={editorDraft.insecureSkipVerify}
                      onCheckedChange={(checked) =>
                        setEditorDraft((prev) =>
                          prev ? { ...prev, insecureSkipVerify: Boolean(checked) } : prev
                        )
                      }
                    />
                    <span>
                      {t(
                        'settings.gitHosts.insecureSkipVerifyLabel',
                        'Skip TLS certificate verification for this instance'
                      )}
                    </span>
                  </label>
                  {editorDraft.insecureSkipVerify ? (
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
                    disabled={testingDraft || savingDraft}
                    onClick={() => void handleTestDraft()}
                  >
                    {testingDraft ? (
                      <Spinner size="small" />
                    ) : (
                      <PlugZap {...stylex.props(styles.icon12)} />
                    )}
                    {t('settings.gitHosts.test', 'Test connection')}
                  </Button>
                  <div {...stylex.props(styles.dialogFooterRight)}>
                    <Button
                      type="button"
                      variant="ghost"
                      size="small"
                      disabled={savingDraft || testingDraft}
                      onClick={() => {
                        setEditorDraft(null);
                        setDraftTestResult(null);
                        setFormError(null);
                      }}
                    >
                      {t('common.cancel', 'Cancel')}
                    </Button>
                    <Button
                      type="submit"
                      variant="primary"
                      size="small"
                      disabled={savingDraft || testingDraft}
                    >
                      {savingDraft ? <Spinner size="small" /> : null}
                      {t('common.save', 'Save')}
                    </Button>
                  </div>
                </div>
              </Dialog.Footer>
            </form>
          </Dialog.Content>
        </Dialog.Root>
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
        <p {...stylex.props(styles.bandNote)} style={{ paddingTop: '12px' }}>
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
      <MachineGitHostsSection key={resolvedMachine.id} machine={resolvedMachine} flush />
    </div>
  );
}
