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
  hasEmptyModelSelectOption,
  resolveAgentAccountKind,
  isManagedAccountProfileAgentType,
  REGISTRY_ACP_AGENTS,
  type AgentConfigCliType,
  type AgentConfigMeta,
  type BuiltinAgentType,
  type MachineAcpBinaryProgressMessage,
  type MachineAcpCapabilitiesRefreshResponse,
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
import type { AcpModelOptionsRefreshProgress } from '@/hooks/use-refresh-machine-acp-capabilities';
import { formatModelOptionsProgressText } from './model-options-progress';
import { AgentIcon } from '@/components/icons/agent-icon';
import { useAcpSelectorOptions } from '@/hooks/use-acp-selector-options';
import { formatLocalizedRelativeTime } from '@/lib/format-relative-time';
import { Menu } from '@lody/ui/menu';
import { ProviderUsageSummary } from './provider-usage-summary';
import { ProviderProgressButton } from './provider-progress-button';
import { useAgentBinaryStatus, type BinaryActions } from './use-agent-binary-status';
import {
  canShowSubscriptionRateLimits,
  getAgentRateLimitEntries,
  getAgentRateLimitWindows,
} from '@/lib/session-usage';

/** Refreshes one Provider; `onModelOptionsProgress` names each model whose options are read. */
export type ProviderRefreshHandler = (
  config: AgentConfigMeta,
  options?: { onModelOptionsProgress?: (progress: AcpModelOptionsRefreshProgress) => void }
) => Promise<
  Pick<MachineAcpCapabilitiesRefreshResponse, 'success' | 'authRequired' | 'error' | 'capability'>
>;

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
    color: colors.secondaryLabel,
  },
  progress: {
    paddingInlineStart: '50px',
    paddingInlineEnd: space[4],
    paddingBottom: space[2],
    fontSize: uiText.captionSize,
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

function previousModelListTime(machine: MachineViewMeta | undefined, config: AgentConfigMeta) {
  if (!machine || machine.id !== config.machineId) return;
  const cached = getReadableAcpCapabilityCacheEntryForRuntimeOverrides(
    machine.acpCapabilities?.[config.id],
    config.runtimeOverrides
  );
  if (
    !cached ||
    cached.cliType !== config.cliType ||
    cached.agentType !== config.agentType ||
    !Number.isFinite(cached.fetchedAt) ||
    cached.fetchedAt <= 0 ||
    hasEmptyModelSelectOption(cached.configOptions)
  )
    return;
  // Registry and custom providers expose their models through config options.
  // Builtin picker defaults can also exist without a cached model list.
  if (
    cached.models.length ||
    cached.configOptions?.some(
      (option) =>
        option.type === 'select' && option.category === 'model' && option.options.length > 0
    )
  )
    return cached.fetchedAt;
}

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
  const [refreshing, setRefreshing] = useState(false);
  const [opening, setOpening] = useState(false);
  const [modelProgress, setModelProgress] = useState<AcpModelOptionsRefreshProgress | null>(null);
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
  const binaryProgressText = binaryProgress ? formatBinaryProgressText(t, binaryProgress) : null;

  const handleDelete = async () => {
    if (!onDelete) return;
    try {
      setDeleting(true);
      await onDelete(config);
      setDeleteOpen(false);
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

  const handleRefresh = async () => {
    if (!onRefresh) return;
    try {
      setRefreshing(true);
      const result = await onRefresh(config, { onModelOptionsProgress: setModelProgress });
      if (result.authRequired) {
        throw new Error(
          t(
            'settings.agent.provider.refreshSignIn',
            'Sign in to this provider on the selected machine, then refresh again.'
          )
        );
      }
      if (!result.success) {
        throw new Error(result.error || t('agents.acpCapabilities.refreshError', 'Refresh failed'));
      }
      if (hasEmptyModelSelectOption(result.capability?.configOptions)) {
        throw new Error(
          t(
            'settings.agent.provider.refreshEmptyCatalog',
            'The provider returned no usable models. Try again.'
          )
        );
      }
      toast.success(
        t('settings.agent.provider.refreshSuccess', 'Refreshed {{name}}', { name: config.name })
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const previousTime = previousModelListTime(machine, config);
      const previous =
        previousTime === undefined
          ? null
          : t('settings.agent.provider.previousModelList', 'Previous model list cached {{ago}}.', {
              ago: formatLocalizedRelativeTime(previousTime, t),
            });
      toast.error(
        t('settings.agent.provider.refreshFailed', 'Failed to refresh {{agent}}', {
          agent: config.name,
        }),
        {
          description: previous ? (
            <>
              {reason}
              <br />
              {previous}
            </>
          ) : (
            reason
          ),
        }
      );
    } finally {
      setRefreshing(false);
      setModelProgress(null);
    }
  };

  const compact = variant === 'card';
  const hasUsageSummary = rateLimitWindows.length > 0;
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
            <ProviderUsageSummary name={config.name} windows={rateLimitWindows} />
          </div>
        ) : null}
        <div {...stylex.props(styles.trailing, inset)}>
          {envCount > 0 && !compact ? (
            <span>{t('settings.agent.provider.envCount', { count: envCount })}</span>
          ) : null}
          {(onRefresh && !review) || onDelete ? (
            <Menu.Root>
              <Menu.Trigger
                render={
                  <Button
                    variant="ghost"
                    size="small"
                    icon
                    disabled={refreshing || opening}
                    aria-label={t('settings.agent.provider.manage', 'Manage {{name}}', {
                      name: config.name,
                    })}
                  >
                    {refreshing || opening ? (
                      <Spinner size="small" />
                    ) : (
                      <MoreHorizontal {...stylex.props(catalog.icon)} />
                    )}
                  </Button>
                }
              />
              <Menu.Content align="end" width="compact">
                {onRefresh && !review ? (
                  <Menu.Item
                    icon={RefreshCw}
                    onClick={() => {
                      void handleRefresh();
                    }}
                  >
                    {t('agents.acpCapabilities.refreshModelsAndModes', 'Refresh models and modes')}
                  </Menu.Item>
                ) : null}
                {onRefresh && !review && onDelete ? <Menu.Separator /> : null}
                {onDelete ? (
                  <Menu.Item icon={Trash2} tone="destructive" onClick={() => setDeleteOpen(true)}>
                    {t('common.delete', 'Delete')}
                  </Menu.Item>
                ) : null}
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
            <AlertDialog.Cancel disabled={deleting}>
              {t('common.cancel', 'Cancel')}
            </AlertDialog.Cancel>
            <Button
              disabled={deleting}
              onClick={() => {
                void handleDelete();
              }}
              variant="destructive"
            >
              {deleting && <Spinner size="small" />}
              {t('common.delete', 'Delete')}
            </Button>
          </AlertDialog.Footer>
        </AlertDialog.Content>
      </AlertDialog.Root>
    </div>
  );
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
  if (agentType === 'antigravity-acp') return 'Antigravity ACP (Legacy)';
  const registry = REGISTRY_ACP_AGENTS.find((a) => a.id === agentType);
  return registry?.name ?? agentType;
}
