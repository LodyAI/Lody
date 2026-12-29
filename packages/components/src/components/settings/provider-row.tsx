import { useProviderQuotaRefresh } from '@/hooks/use-provider-quota-refresh';
import { text as uiText } from '@lody/ui/tokens/scales.stylex';
import { useId, useMemo, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { useAtomValue } from 'jotai';
import { Download, MoreHorizontal, RefreshCw, Trash2 } from 'lucide-react';
import { Spinner } from '@lody/ui/spinner';
import {
  getBuiltinAgentByAgentType,
  getManagedBuiltinRuntimeByAgentType,
  getReadableAcpCapabilityCacheEntryForRuntimeOverrides,
  resolveAgentAccountKind,
  isManagedAccountProfileAgentType,
  REGISTRY_ACP_AGENTS,
  type AgentConfigCliType,
  type AgentConfigMeta,
  type BuiltinAgentType,
  type MachineAcpBinaryProgressMessage,
  type MachineViewMeta,
} from '@lody/shared';
import { toast } from '@/lib/toast';
import { Button } from '@lody/ui/button';
import { AlertDialog } from '@/ui/dialog';
import { withClassName } from '@/lib/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space } from '@lody/ui/tokens/scales.stylex';
import { settingsCatalog as catalog, settingsSurface as surface } from './surface';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { useMachineAcpBinaryProgress } from '@/hooks/use-machine-acp-binary-progress';
import { formatModelOptionsProgressText } from './model-options-progress';
import { useProviderRefresh, type ProviderRefreshHandler } from './use-provider-refresh';
import { AgentIcon } from '@/components/icons/agent-icon';
import { useAcpSelectorOptions } from '@/hooks/use-acp-selector-options';
import { formatLocalizedRelativeTime } from '@/lib/format-relative-time';
import { Menu } from '@lody/ui/menu';
import { Tooltip } from '@lody/ui/tooltip';
import { RefreshGlyph } from '@/components/shared/refresh-glyph';
import { ProviderUsageSummary } from './provider-usage-summary';
import { canShowCodexResetForecast } from '@/lib/codex-reset-forecast';
import { ProviderProgressButton } from './provider-progress-button';
import { useAgentBinaryStatus, type BinaryActions } from './use-agent-binary-status';
import {
  canShowSubscriptionRateLimits,
  getAgentRateLimitEntries,
  getAgentRateLimitWindows,
} from '@/lib/session-usage';

export type { ProviderRefreshHandler } from './use-provider-refresh';

const WIDE = '@container (min-width: 540px)';
const NARROW = '@container (width < 540px)';
const styles = stylex.create({
  root: { minWidth: 0, containerType: 'inline-size' },
  row: {
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) fit-content(55%) auto',
    alignItems: 'center',
    minWidth: 0,
    paddingInlineEnd: space[4],
  },
  main: { gridColumn: 1, gridRow: 1, gap: '10px', paddingInline: space[4] },
  mainList: { gap: space[3] },
  // The identity, runtime and menu share a center line. Quota owns the bottom
  // inset when present, even if a translated runtime message wraps.
  inset: { paddingBlock: space[2] },
  insetList: { paddingBlock: space[3] },
  withUsage: { paddingBlockEnd: 0 },
  icon: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
    width: '24px',
    height: '24px',
    color: colors.label,
  },
  iconList: { width: '32px', height: '32px' },
  glyph: { width: '16px', height: '16px' },
  glyphList: { width: '20px', height: '20px' },
  body: { flexGrow: 1, minWidth: 0 },
  title: { alignItems: 'baseline' },
  version: {
    fontSize: uiText.captionSize,
    lineHeight: uiText.captionLeading,
    color: colors.secondaryLabel,
    fontVariantNumeric: 'tabular-nums',
    overflowWrap: 'anywhere',
  },
  runtime: {
    gridColumn: { default: '1 / -1', [WIDE]: '2' },
    gridRow: { default: '2', [WIDE]: '1' },
    display: 'flex',
    alignItems: 'center',
    justifyContent: { default: 'flex-start', [WIDE]: 'flex-end' },
    flexWrap: 'wrap',
    columnGap: { default: space[2], [WIDE]: space[3] },
    rowGap: space[1.5],
    paddingInlineStart: { default: '50px', [WIDE]: 0 },
    paddingInlineEnd: { default: 0, [WIDE]: space[2] },
    minWidth: 0,
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    fontVariantNumeric: 'tabular-nums',
    color: colors.secondaryLabel,
  },
  runtimeList: { paddingInlineStart: { default: '60px', [WIDE]: 0 } },
  runtimeBelow: { paddingBlockStart: { [NARROW]: 0 } },
  runtimeBelowWithUsage: { paddingBlockStart: { [NARROW]: space[1.5] } },
  transfer: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
    overflowWrap: 'anywhere',
  },
  failure: {
    color: colors.warning,
    overflowWrap: 'anywhere',
    textAlign: { default: 'start', [WIDE]: 'end' },
  },
  // Quota is never worth the name it would squeeze: it takes the line under
  // the identity, aligned with the name text, and wraps at full row width.
  usage: {
    gridColumn: '1 / -1',
    gridRow: 3,
    display: 'flex',
    justifyContent: 'flex-start',
    paddingInlineStart: '50px',
    paddingTop: space[1],
    paddingBottom: space[2],
  },
  usageList: { paddingInlineStart: '60px' },
  trailing: {
    gridColumn: 3,
    gridRow: 1,
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
  },
  tooltipDetail: { display: 'block', color: colors.secondaryLabel },
  progress: {
    paddingInlineStart: '50px',
    paddingInlineEnd: space[4],
    paddingBottom: space[2],
    fontSize: uiText.captionSize,
    lineHeight: uiText.captionLeading,
    color: colors.secondaryLabel,
  },
});

export type ProviderRowProps = BinaryActions & {
  config: AgentConfigMeta;
  machine: MachineViewMeta | undefined;
  /** The row shows progress while a returned promise is pending. */
  onEdit: (config: AgentConfigMeta) => void | Promise<void>;
  onDelete?: (config: AgentConfigMeta) => Promise<void>;
  onRefresh?: ProviderRefreshHandler;
  /**
   * Density: `card` is the compact line of the desktop provider card, `list`
   * the roomier mobile one. Neither draws a surface: the list draws one card
   * for all its providers and the rule between them.
   */
  variant?: 'card' | 'list';
  /**
   * How much the provider is used on its machine. A compact row states it on
   * its second line, with the default model, so a short list still says what
   * each provider is for and whether anyone reaches for it.
   */
  usage?: { conversations: number; lastUsedAt: number | null };
  /** Layout only. */
  className?: string;
};

/** One provider entry, as a line of its machine's provider card. Signing in
 *  again lives in the provider's detail dialog (`AgentConfigDialog`), not here:
 *  only some providers can sign in at all. */
export function ProviderRow({
  config,
  machine,
  onEdit,
  onDelete,
  onRefresh,
  onCheckBinaryStatus,
  onInstallBinary,
  variant = 'card',
  usage,
  className,
}: ProviderRowProps) {
  const { t } = useTranslation();
  const { cliType, agentType } = config;
  const envCount = Object.keys(config.env || {}).length;
  // The cached model capabilities shared with the composer. Quota refresh is separate.
  const selector = useAcpSelectorOptions({
    configId: config.id,
    cliType,
    agentType,
    runtimeOverrides: config.runtimeOverrides,
    machine,
  });
  // A model the runtime calls "default" names nothing, so the row leaves it out.
  const defaultModel =
    selector.defaultModelId && selector.defaultModelId.toLowerCase() !== 'default'
      ? (selector.modelOptions.find((option) => option.value === selector.defaultModelId)?.label ??
        null)
      : null;
  const capability = machine?.acpCapabilities?.[config.id]?.rateLimits;
  const showRateLimits = canShowSubscriptionRateLimits({ cliType, agentType, config, capability });
  useProviderQuotaRefresh(machine?.id, config.id, showRateLimits && capability?.query === true);

  // Reported subscription windows for this exact provider configuration.
  const rateLimitWindows = useMemo(() => {
    if (!showRateLimits || !machine?.raceLimits) return [];
    for (const entry of getAgentRateLimitEntries(machine.raceLimits, agentType, config.id)) {
      const windows = getAgentRateLimitWindows(entry.limits);
      if (windows.length > 0) return windows;
    }
    return [];
  }, [showRateLimits, machine?.raceLimits, agentType, config.id]);

  // Codex-only: the third-party reset forecast for OpenAI's own usage limits.
  const showResetForecast = canShowCodexResetForecast({ cliType, agentType, config });

  // What kind of provider this is, when it is not one Lody ships: a fact of the
  // meta line, in words, not a pill on every row.
  const kind =
    cliType === 'builtin'
      ? null
      : cliType === 'custom'
        ? t('settings.agent.dialog.group.custom', 'Custom')
        : t('settings.agent.dialog.group.registry', 'ACP Provider');
  const accountKind = resolveAgentAccountKind(config);
  const isolatedAccount = accountKind !== undefined && accountKind !== 'gateway';
  const accountModeFact =
    cliType === 'builtin' &&
    !config.brandId &&
    accountKind !== 'gateway' &&
    (agentType === 'codex' || isManagedAccountProfileAgentType(agentType))
      ? accountKind === 'custom-api'
        ? t('settings.agent.codex.customApi', 'Custom API')
        : isolatedAccount
          ? accountKind === 'isolated-shared'
            ? t(
                'settings.agent.provider.isolatedSharedAssets',
                'Isolated account · Shared host assets'
              )
            : t('settings.agent.provider.isolatedAccount', 'Isolated account')
          : t('settings.agent.provider.machineDefaultAccount', 'Machine default')
      : null;

  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [opening, setOpening] = useState(false);
  const {
    refreshing,
    modelProgress,
    runtimeProgress,
    refresh: handleRefresh,
  } = useProviderRefresh({ config, machine, onRefresh });
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const managed =
    cliType === 'builtin' &&
    config.usesManagedRuntime &&
    !config.needsReview &&
    machine?.id === config.machineId
      ? getManagedBuiltinRuntimeByAgentType(agentType)
      : undefined;
  const binary = useAgentBinaryStatus({
    machine,
    agentType,
    enabled: !!managed && !config.runtimeOverrides?.[managed.pathKey]?.trim(),
    managed: !!managed,
    onCheckBinaryStatus,
    onInstallBinary,
  });
  const { installedVersion, targetVersion, progress, failed, checkFailed, action } = binary;
  const versionId = useId();
  const versionLabel =
    installedVersion && managed && config.name !== managed.displayName
      ? `${managed.displayName} ${installedVersion}`
      : installedVersion;
  const ActionIcon = failed ? RefreshCw : Download;
  const binaryProgress = useMachineAcpBinaryProgress(
    runtime,
    refreshing && !managed ? (machine?.id ?? null) : null,
    config.agentType
  );
  const matchingBinaryProgress =
    binaryProgress &&
    (binaryProgress.configId === undefined || binaryProgress.configId === config.id)
      ? binaryProgress
      : null;
  // Managed builtin rows already render download/verify/extract/publish status
  // via useAgentBinaryStatus in styles.runtime; keep styles.progress scoped to
  // unmanaged runtimes (such as cold npx installs) and per-model option reads.
  const activeRefreshProgress = !managed ? (runtimeProgress ?? matchingBinaryProgress) : null;
  const binaryProgressText = activeRefreshProgress
    ? formatRefreshRuntimeProgressText(t, activeRefreshProgress)
    : null;

  const handleDelete = async () => {
    if (!onDelete || deleting) return;
    setDeleteOpen(false);
    setDeleting(true);
    try {
      await onDelete(config);
    } catch (error) {
      toast.error(t('agents.deleteConfigError', 'Failed to delete configuration'), {
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setDeleting(false);
    }
  };

  const handleEdit = async () => {
    if (opening) return;
    const opened = onEdit(config);
    if (!opened) return;
    setOpening(true);
    try {
      await opened;
    } finally {
      setOpening(false);
    }
  };

  // When the machine last read this provider's catalog, for the refresh tooltip.
  const lastFetchedAt = (() => {
    if (!machine || machine.id !== config.machineId) return undefined;
    const cached = getReadableAcpCapabilityCacheEntryForRuntimeOverrides(
      machine.acpCapabilities?.[config.id],
      config.runtimeOverrides
    );
    return cached && Number.isFinite(cached.fetchedAt) && cached.fetchedAt > 0
      ? cached.fetchedAt
      : undefined;
  })();

  const compact = variant === 'card';
  const hasUsageSummary = rateLimitWindows.length > 0 || showResetForecast;
  const inset = [compact ? styles.inset : styles.insetList, hasUsageSummary && styles.withUsage];
  const review = config.needsReview
    ? t('settings.agent.machineOwned.needsReview', 'Needs your review before it can run')
    : null;
  const facts = compact
    ? [
        review,
        kind,
        accountModeFact,
        defaultModel,
        usage && usage.conversations > 0
          ? t('settings.agent.provider.conversationCount', '{{count}} conversations', {
              count: usage.conversations,
            })
          : null,
        usage?.lastUsedAt != null
          ? t('settings.agent.provider.lastUsed', 'Used {{ago}}', {
              ago: formatLocalizedRelativeTime(usage.lastUsedAt, t),
            })
          : null,
        envCount > 0 ? t('settings.agent.provider.envCount', { count: envCount }) : null,
      ].filter((fact): fact is string => fact != null)
    : [review, kind, accountModeFact].filter((fact): fact is string => fact != null);
  return (
    <div
      data-testid="agent-provider"
      data-agent-config-id={config.id}
      data-machine-id={config.machineId}
      {...withClassName(stylex.props(styles.root), className)}
    >
      <div {...stylex.props(styles.row, surface.pressableLine)}>
        <button
          type="button"
          onClick={() => void handleEdit()}
          aria-busy={opening || undefined}
          {...stylex.props(catalog.rowMain, styles.main, !compact && styles.mainList, inset)}
          aria-label={t('agents.editConfig', 'Edit config')}
          aria-describedby={versionLabel ? versionId : undefined}
        >
          <div {...stylex.props(styles.icon, !compact && styles.iconList)}>
            <AgentIcon
              cliType={cliType}
              agentType={agentType}
              brandId={config.brandId}
              env={config.env}
              className={stylex.props(compact ? styles.glyph : styles.glyphList).className}
            />
          </div>
          <div {...stylex.props(styles.body)}>
            <div {...stylex.props(catalog.titleLine, styles.title)}>
              <span data-testid="agent-provider-name" {...stylex.props(catalog.name)}>
                {config.name}
              </span>
              {versionLabel && (
                <span id={versionId} {...stylex.props(styles.version)}>
                  {versionLabel}
                </span>
              )}
            </div>
            {facts.length > 0 ? (
              <span {...stylex.props(catalog.meta)}>
                <span {...stylex.props(catalog.truncate)}>{facts.join(' · ')}</span>
              </span>
            ) : null}
          </div>
        </button>
        {managed && (action || progress) && (
          <div
            {...stylex.props(
              styles.runtime,
              inset,
              !compact && styles.runtimeList,
              hasUsageSummary ? styles.runtimeBelowWithUsage : styles.runtimeBelow
            )}
          >
            {checkFailed ? (
              <span {...stylex.props(styles.failure)}>
                {t('agents.acpBinary.statusError', 'Could not check the agent download')}
              </span>
            ) : progress ? (
              <span role="status" {...stylex.props(styles.transfer)}>
                <Spinner size="small" />
                {[targetVersion, formatBinaryProgressText(t, progress)].filter(Boolean).join(' · ')}
              </span>
            ) : failed ? (
              <span {...stylex.props(styles.failure)}>
                {[targetVersion, t('settings.agent.provider.binaryFailed', 'Download failed')]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            ) : null}
            {action && (
              <ProviderProgressButton
                {...action}
                icon={checkFailed ? undefined : <ActionIcon {...stylex.props(catalog.icon)} />}
              />
            )}
          </div>
        )}
        {hasUsageSummary ? (
          <div {...stylex.props(styles.usage, !compact && styles.usageList)}>
            <ProviderUsageSummary
              name={config.name}
              windows={rateLimitWindows}
              showResetForecast={showResetForecast}
            />
          </div>
        ) : null}
        <div {...stylex.props(styles.trailing, inset)}>
          {envCount > 0 && !compact ? (
            <span>{t('settings.agent.provider.envCount', { count: envCount })}</span>
          ) : null}
          {onRefresh && !review ? (
            <Tooltip.Root>
              <Tooltip.Trigger
                render={
                  <Button
                    variant="ghost"
                    size="small"
                    icon
                    data-testid="agent-provider-refresh"
                    disabled={refreshing || opening}
                    aria-busy={refreshing || undefined}
                    aria-label={t('settings.agent.provider.refreshNamed', 'Refresh {{name}}', {
                      name: config.name,
                    })}
                    onClick={() => void handleRefresh()}
                  >
                    <RefreshGlyph spinning={refreshing} xstyle={catalog.icon} />
                  </Button>
                }
              />
              <Tooltip.Content>
                {refreshing
                  ? t('settings.agent.provider.refreshing', 'Refreshing models and modes…')
                  : t('agents.acpCapabilities.refreshModelsAndModes', 'Refresh models and modes')}
                {!refreshing && lastFetchedAt !== undefined ? (
                  <span {...stylex.props(styles.tooltipDetail)}>
                    {t('settings.agent.provider.lastRefreshed', 'Last read {{ago}}', {
                      ago: formatLocalizedRelativeTime(lastFetchedAt, t),
                    })}
                  </span>
                ) : null}
              </Tooltip.Content>
            </Tooltip.Root>
          ) : null}
          {onDelete ? (
            <Menu.Root>
              <Menu.Trigger
                render={
                  <Button
                    variant="ghost"
                    size="small"
                    icon
                    disabled={refreshing || opening || deleting}
                    aria-label={t('settings.agent.provider.manage', 'Manage {{name}}', {
                      name: config.name,
                    })}
                  >
                    {opening || deleting ? (
                      <Spinner size="small" />
                    ) : (
                      <MoreHorizontal {...stylex.props(catalog.icon)} />
                    )}
                  </Button>
                }
              />
              <Menu.Content align="end" width="compact">
                <Menu.Item icon={Trash2} tone="destructive" onClick={() => setDeleteOpen(true)}>
                  {t('common.delete', 'Delete')}
                </Menu.Item>
              </Menu.Content>
            </Menu.Root>
          ) : null}
        </div>
      </div>
      {refreshing && (modelProgress || binaryProgressText) ? (
        <div role="status" {...stylex.props(styles.progress)}>
          {modelProgress ? formatModelOptionsProgressText(t, modelProgress) : binaryProgressText}
        </div>
      ) : null}
      <AlertDialog.Root open={deleteOpen} onOpenChange={setDeleteOpen}>
        <AlertDialog.Content>
          <AlertDialog.Header>
            <AlertDialog.Title>
              {t('agents.deleteConfigConfirm', 'Delete Configuration')}
            </AlertDialog.Title>
            <AlertDialog.Description>
              {isolatedAccount
                ? t('settings.agent.provider.deleteIsolatedDescription', {
                    name: config.name,
                    defaultValue:
                      'Delete "{{name}}"? Its isolated account credentials on this machine will be cleared, while existing conversation history is kept.',
                  })
                : t('agents.deleteConfigConfirmDescription', {
                    name: config.name,
                    defaultValue:
                      'Are you sure you want to delete "{{name}}"? This action cannot be undone.',
                  })}
            </AlertDialog.Description>
          </AlertDialog.Header>
          <AlertDialog.Footer>
            <AlertDialog.Cancel>{t('common.cancel', 'Cancel')}</AlertDialog.Cancel>
            <Button
              onClick={() => {
                void handleDelete();
              }}
              variant="destructive"
            >
              {t('common.delete', 'Delete')}
            </Button>
          </AlertDialog.Footer>
        </AlertDialog.Content>
      </AlertDialog.Root>
    </div>
  );
}

function formatRefreshRuntimeProgressText(
  t: ReturnType<typeof useTranslation>['t'],
  progress: Pick<MachineAcpBinaryProgressMessage, 'status' | 'percent'>
): string | null {
  if (
    progress.status === 'downloading' ||
    progress.status === 'verifying' ||
    progress.status === 'extracting' ||
    progress.status === 'publishing'
  ) {
    return formatBinaryProgressText(t, progress);
  }
  if (progress.status === 'installed') {
    return t('settings.agent.dialog.probing', 'Probing…');
  }
  return null;
}

function formatBinaryProgressText(
  t: ReturnType<typeof useTranslation>['t'],
  progress: Pick<MachineAcpBinaryProgressMessage, 'status' | 'percent'>
): string {
  if (progress.status === 'downloading') {
    if (typeof progress.percent === 'number') {
      return t('settings.agent.provider.binaryDownloadingPercent', 'Downloading {{percent}}%', {
        percent: Math.round(progress.percent),
      });
    }
    return t('settings.agent.provider.binaryDownloading', 'Downloading');
  }
  if (progress.status === 'verifying') {
    return t('settings.agent.provider.binaryVerifying', 'Verifying');
  }
  if (progress.status === 'extracting') {
    return t('settings.agent.provider.binaryExtracting', 'Extracting');
  }
  if (progress.status === 'publishing') {
    return t('settings.agent.provider.binaryPublishing', 'Installing');
  }
  if (progress.status === 'not-installed') {
    return t('settings.agent.provider.binaryRequired', 'Download required');
  }
  if (progress.status === 'error') {
    return t('settings.agent.provider.binaryFailed', 'Download failed');
  }
  if (progress.status === 'installed') {
    return t('settings.agent.provider.binaryReady', 'Ready');
  }
  return t('settings.agent.provider.binaryChecking', 'Checking');
}

export function labelForAgent(cliType: AgentConfigCliType, agentType: string): string {
  if (cliType === 'builtin') {
    if (agentType === 'sorbet') return 'Lody Agent';
    if (agentType === 'claude') return 'Claude';
    if (agentType === 'codex') return 'Codex';
    if (agentType === 'antigravity') return 'Antigravity';
    return getBuiltinAgentByAgentType(agentType as BuiltinAgentType)?.displayName ?? agentType;
  }
  if (cliType === 'custom') {
    return 'Custom';
  }
  const registry = REGISTRY_ACP_AGENTS.find((a) => a.id === agentType);
  return registry?.name ?? agentType;
}
