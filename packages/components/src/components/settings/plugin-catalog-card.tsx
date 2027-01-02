import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { ArrowUpRight, BadgeCheck, SlidersHorizontal } from 'lucide-react';
import { Badge } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
import { Switch } from '@lody/ui/switch';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, duration, ease, focus, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { pluginCapabilities } from '@lody/shared/plugins/capabilities';
import type { PluginLifecyclePhase } from '@lody/shared/plugins/machine-rpc';
import {
  normalizePluginAuthor,
  type PluginManifest,
  type PluginStage,
} from '@lody/shared/plugins/manifest-schema';
import { openExternalUrl } from '@/lib/native-browser';
import {
  resolveLocalizedPluginDescription,
  resolvePluginTileArchetype,
} from '../../plugins/builtins/manifest-text';
import type { ClientCatalogInstallation } from '../../plugins/client-host-provider';
import { pluginSafeMode } from '../../plugins/safe-mode';
import { useHasPluginInstallationSettings } from '../../plugins/shell-surfaces';
import {
  isPluginFailedPhase,
  isPluginTransitionPhase,
  PluginPhaseBadge,
  type InspectorAction,
  type PluginConfigChangeValue,
  type PluginInspection,
} from './plugin-lifecycle-inspector';
import { settingsSurface } from './surface';

export interface ResolvedPluginRow {
  readonly entry: ClientCatalogInstallation;
  /** `entry.dev.manifest`, with built-in text in the product language. */
  readonly manifest: ClientCatalogInstallation['dev']['manifest'];
  readonly entryKey: string;
  readonly selectionId: string;
  readonly clientDiagnostics: readonly string[];
  readonly activeInspection?: PluginInspection;
  readonly phase?: PluginLifecyclePhase;
  readonly canControlMachine: boolean;
  readonly machineName?: string;
  readonly machineVisible: boolean;
  readonly performMachine: (
    action: InspectorAction,
    changes?: Record<string, PluginConfigChangeValue>,
    projectId?: string
  ) => Promise<void>;
  readonly saveSecret?: (fieldKey: string, value: string) => Promise<void>;
}

const styles = stylex.create({
  pluginRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    minWidth: 0,
  },
  pluginRowMain: {
    boxSizing: 'border-box',
    margin: 0,
    paddingInlineStart: space[4],
    paddingInlineEnd: space[2],
    paddingBlock: space[3],
    borderWidth: 0,
    borderStyle: 'none',
    backgroundColor: 'transparent',
    color: 'inherit',
    fontFamily: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
    WebkitTapHighlightColor: 'transparent',
    display: 'flex',
    alignItems: 'flex-start',
    gap: space[3],
    minWidth: 0,
    flexGrow: 1,
    borderRadius: radius.medium,
    outline: 'none',
    boxShadow: {
      default: 'none',
      ':focus-visible': `inset 0 0 0 ${focus.ringWidth} ${colors.accent}`,
    },
  },
  appTile: {
    flexShrink: 0,
    width: '40px',
    height: '40px',
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    transitionProperty: 'background-color, color, opacity',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  appTileLarge: {
    width: '44px',
    height: '44px',
  },
  appTileAccent: {
    backgroundColor: `color-mix(in oklab, ${colors.accent} 13%, ${colors.wellBackground})`,
    color: colors.accent,
  },
  appTileEmerald: {
    backgroundColor: `color-mix(in oklab, ${colors.success} 13%, ${colors.wellBackground})`,
    color: colors.success,
  },
  appTileAmber: {
    backgroundColor: `color-mix(in oklab, ${colors.warning} 14%, ${colors.wellBackground})`,
    color: colors.warning,
  },
  appTileMuted: {
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 5.5%)`,
    color: colors.tertiaryLabel,
  },
  cardBody: {
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
    minWidth: 0,
    flexGrow: 1,
  },
  cardTitleRow: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[1.5],
    minWidth: 0,
  },
  cardTitle: {
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    fontWeight: 600,
    letterSpacing: text.headingTracking,
    color: colors.label,
  },
  cardTitleMuted: {
    color: colors.secondaryLabel,
  },
  stagePill: {
    display: 'inline-flex',
    alignItems: 'center',
    paddingBlock: '1px',
    paddingInline: space[2],
    borderRadius: radius.full,
    cornerShape: corner.round,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 500,
  },
  stageExperimental: {
    backgroundColor: `color-mix(in oklab, ${colors.warning} 14%, transparent)`,
    color: colors.warning,
  },
  stageBeta: {
    backgroundColor: `color-mix(in oklab, ${colors.accent} 13%, transparent)`,
    color: colors.accent,
  },
  stageInternal: {
    backgroundColor: `color-mix(in oklab, ${colors.label} 7%, transparent)`,
    color: colors.secondaryLabel,
  },
  cardDescription: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    display: '-webkit-box',
    WebkitLineClamp: 2,
    WebkitBoxOrient: 'vertical',
    overflow: 'hidden',
  },
  cardMetaRow: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[1.5],
    marginTop: '2px',
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.tertiaryLabel,
  },
  authorInline: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    color: colors.secondaryLabel,
    fontWeight: 500,
  },
  officialCheck: {
    color: colors.accent,
    flexShrink: 0,
  },
  authorLinkButton: {
    margin: 0,
    padding: 0,
    borderWidth: 0,
    borderRadius: radius.mini,
    backgroundColor: 'transparent',
    fontFamily: 'inherit',
    fontSize: 'inherit',
    fontWeight: 500,
    color: {
      default: colors.secondaryLabel,
      '@media (hover: hover)': {
        ':hover': colors.label,
      },
    },
    outline: 'none',
    boxShadow: {
      default: 'none',
      ':focus-visible': `0 0 0 ${focus.ringWidth} ${colors.accent}`,
    },
    display: 'inline-flex',
    alignItems: 'center',
    gap: '3px',
    cursor: 'pointer',
    WebkitTapHighlightColor: 'transparent',
  },
  metaDot: {
    color: colors.tertiaryLabel,
    userSelect: 'none',
  },
  tabularVersion: {
    fontVariantNumeric: 'tabular-nums',
  },
  cardActions: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    flexShrink: 0,
    paddingInlineEnd: space[4],
  },
  configureIcon: {
    width: '15px',
    height: '15px',
    color: colors.secondaryLabel,
  },
});

export function isPluginRowEnabled({
  entry,
  phase,
}: Pick<ResolvedPluginRow, 'entry' | 'phase'>): boolean {
  const isWorkspaceClient = entry.sourceKey === 'workspace';
  return isWorkspaceClient
    ? entry.enabled
    : phase !== undefined
      ? phase !== 'disabled'
      : entry.enabled;
}

export function isPluginHostSwitchDisabled(
  {
    entry,
    phase,
    canControlMachine,
    activeInspection,
  }: Pick<ResolvedPluginRow, 'entry' | 'phase' | 'canControlMachine' | 'activeInspection'>,
  toggleBusy: boolean
): boolean {
  const isWorkspaceClient = entry.sourceKey === 'workspace';
  return (
    pluginSafeMode() ||
    toggleBusy ||
    (!isWorkspaceClient &&
      (!canControlMachine ||
        phase === 'starting' ||
        phase === 'draining' ||
        phase === 'closing' ||
        activeInspection?.restartBlocker?.code === 'pending_work' ||
        activeInspection?.restartBlocker?.code === 'closing' ||
        activeInspection?.restartBlocker?.code === 'retired_cleanup_failed'))
  );
}

export function doesPluginMachineRowNeedSetup({
  entry,
  phase,
  activeInspection,
}: Pick<ResolvedPluginRow, 'entry' | 'phase' | 'activeInspection'>): boolean {
  if (entry.sourceKey === 'workspace' || !activeInspection) return false;
  if (phase === 'pending_configuration') return true;
  const configured = activeInspection.configured;
  const missingRequired = Object.entries(entry.dev.manifest.config ?? {}).some(
    ([k, f]) => f.required && !configured.includes(k)
  );
  return Boolean(entry.dev.manifest.onboarding || missingRequired);
}

export function formatPluginCapabilitySummary(
  manifest: PluginManifest,
  t: ReturnType<typeof useTranslation>['t'],
  hasPairedMachineHalf = false
): string {
  if (manifest.themes?.length) return t('settings.plugins.capTheme', 'Theme');
  const rawCaps = pluginCapabilities(manifest);
  const caps = hasPairedMachineHalf ? [...new Set(['client', 'machine', ...rawCaps])] : rawCaps;
  if (caps.length === 0) return t('settings.plugins.client');
  return caps
    .map((cap) => {
      const label = (
        {
          client: 'client',
          machine: 'machine',
          mcpServers: 'mcp',
          acpProviders: 'acp',
          secrets: 'secrets',
        } as Record<string, string>
      )[cap];
      return label ? t(`settings.plugins.${label}`) : cap;
    })
    .join(' · ');
}

export function PluginAppTile({
  manifest,
  enabled,
  large = false,
}: {
  manifest: PluginManifest;
  enabled: boolean;
  large?: boolean;
}) {
  const iconSize = large ? 20 : 18;
  const iconStroke = large ? 2 : 1.75;
  const { tone, Icon } = resolvePluginTileArchetype(manifest);
  const toneStyle =
    tone === 'emerald'
      ? styles.appTileEmerald
      : tone === 'amber'
        ? styles.appTileAmber
        : styles.appTileAccent;

  return (
    <span
      aria-hidden="true"
      {...stylex.props(
        styles.appTile,
        large && styles.appTileLarge,
        enabled ? toneStyle : styles.appTileMuted
      )}
    >
      <Icon
        size={iconSize}
        strokeWidth={iconStroke}
        absoluteStrokeWidth
        aria-hidden="true"
      />
    </span>
  );
}

export function PluginStagePill({ stage }: { stage?: PluginStage }) {
  const { t } = useTranslation();
  if (!stage || stage === 'stable') return null;
  const label =
    stage === 'experimental'
      ? t('settings.plugins.stage.experimental', 'Experimental')
      : stage === 'beta'
        ? t('settings.plugins.stage.beta', 'Beta')
        : t('settings.plugins.stage.internal', 'Internal');
  return (
    <span
      {...stylex.props(
        styles.stagePill,
        stage === 'experimental' && styles.stageExperimental,
        stage === 'beta' && styles.stageBeta,
        stage === 'internal' && styles.stageInternal
      )}
    >
      {label}
    </span>
  );
}

export function PluginAuthorMeta({
  author,
  interactiveLink = false,
}: {
  author: ReturnType<typeof normalizePluginAuthor>;
  interactiveLink?: boolean;
}) {
  const { t } = useTranslation();
  if (!author) return null;
  const content = author.official ? (
    <span {...stylex.props(styles.authorInline)}>
      <BadgeCheck
        size={12}
        strokeWidth={1.75}
        absoluteStrokeWidth
        aria-hidden="true"
        {...stylex.props(styles.officialCheck)}
      />
      <span>{author.name}</span>
    </span>
  ) : (
    <span {...stylex.props(styles.authorInline)}>
      {t('settings.plugins.byAuthor', 'by {{author}}', { author: author.name })}
    </span>
  );

  if (interactiveLink && author.url) {
    return (
      <button
        type="button"
        {...stylex.props(styles.authorLinkButton)}
        onClick={() => openExternalUrl(author.url!)}
      >
        {content}
        <ArrowUpRight size={12} strokeWidth={1.75} absoluteStrokeWidth aria-hidden="true" />
      </button>
    );
  }
  return content;
}

export function PluginCatalogCard({
  row,
  machineRows = [],
  showMachineBadge = false,
  onOpenDetail,
  onToggleHost,
  toggleBusy,
}: {
  row: ResolvedPluginRow;
  machineRows?: readonly ResolvedPluginRow[];
  showMachineBadge?: boolean;
  onOpenDetail: (initialForm?: 'enable' | 'configure', setupMachineSelectionId?: string) => void;
  onToggleHost: (nextChecked: boolean) => void;
  toggleBusy: boolean;
}) {
  const { t } = useTranslation();
  const { entry, manifest, activeInspection, phase, canControlMachine } = row;
  const author = normalizePluginAuthor(manifest.author);
  const description = resolveLocalizedPluginDescription(manifest, t);
  const hasCustomSettings = useHasPluginInstallationSettings(entry);
  const isWorkspaceClient = entry.sourceKey === 'workspace';
  const hasPairedMachines = isWorkspaceClient && machineRows.length > 0;
  const isEnabled = isPluginRowEnabled(row);
  const isFailedPhase = isPluginFailedPhase(phase);
  const isTransitionPhase = isPluginTransitionPhase(phase);
  const switchDisabled = isPluginHostSwitchDisabled(row, toggleBusy);

  const activeMachineRows = hasPairedMachines ? machineRows.filter(isPluginRowEnabled) : [];
  const failedMachineRows = hasPairedMachines
    ? machineRows.filter((m) => isPluginFailedPhase(m.phase))
    : [];
  const pendingSetupMachineRows = hasPairedMachines
    ? machineRows.filter(
        (m) =>
          m.phase === 'pending_configuration' ||
          (!isPluginRowEnabled(m) && m.canControlMachine && doesPluginMachineRowNeedSetup(m))
      )
    : [];
  const runningMachineRows = hasPairedMachines
    ? machineRows.filter(
        (m) =>
          isPluginRowEnabled(m) &&
          m.phase !== 'pending_configuration' &&
          !isPluginFailedPhase(m.phase)
      )
    : [];

  const unifiedMachineStatusPill = (() => {
    if (!hasPairedMachines) return null;
    if (!isEnabled) {
      if (activeMachineRows.length === 0) return null;
      return (
        <Badge role="status" tone="warning" data-plugin-machine-status="daemon-active">
          {activeMachineRows.length === 1
            ? t('settings.plugins.daemonActiveOne', 'Daemon active on 1 machine')
            : t('settings.plugins.daemonActiveCount', 'Daemon active on {{count}} machines', {
                count: activeMachineRows.length,
              })}
        </Badge>
      );
    }
    if (failedMachineRows.length > 0 && failedMachineRows[0]!.phase) {
      return <PluginPhaseBadge phase={failedMachineRows[0]!.phase} />;
    }
    if (runningMachineRows.length === 0 && pendingSetupMachineRows.length > 0) {
      const targetMachine = pendingSetupMachineRows[0]!;
      return (
        <Badge role="status" tone="warning" data-plugin-machine-status="pending-setup">
          {pendingSetupMachineRows.length === 1
            ? t('settings.plugins.pendingSetupOnMachine', 'Pending setup on {{machine}}', {
                machine:
                  targetMachine.machineName ??
                  targetMachine.entry.machineId ??
                  targetMachine.entry.dev.machineId,
              })
            : t('settings.plugins.pendingSetupCount', 'Pending setup on {{count}} machines', {
                count: pendingSetupMachineRows.length,
              })}
        </Badge>
      );
    }
    if (runningMachineRows.length > 0) {
      return (
        <Badge role="status" tone="success" data-plugin-machine-status="active">
          {runningMachineRows.length === 1
            ? t('settings.plugins.machinesActiveOne', '1 machine active')
            : t('settings.plugins.machinesActiveCount', '{{count}} machines active', {
                count: runningMachineRows.length,
              })}
        </Badge>
      );
    }
    return (
      <Badge role="status" tone="neutral" data-plugin-machine-status="inactive">
        {t('settings.plugins.noMachinesActive', 'No machines active')}
      </Badge>
    );
  })();

  const capSummary = formatPluginCapabilitySummary(manifest, t, hasPairedMachines);
  const singleUnifiedSetupMachine =
    hasPairedMachines &&
    isEnabled &&
    runningMachineRows.length === 0 &&
    pendingSetupMachineRows.length === 1 &&
    pendingSetupMachineRows[0]!.canControlMachine
      ? pendingSetupMachineRows[0]
      : undefined;
  const showSetupCta =
    (!isWorkspaceClient && phase === 'pending_configuration' && canControlMachine) ||
    Boolean(singleUnifiedSetupMachine);
  const hasSettingsAffordance =
    hasCustomSettings ||
    hasPairedMachines ||
    Boolean(manifest.themes?.length) ||
    (!isWorkspaceClient && Boolean(activeInspection)) ||
    Boolean(entry.workflowApproval);

  return (
    <article
      data-plugin-card={entry.pluginId}
      data-plugin-enabled={isEnabled ? 'true' : 'false'}
      {...stylex.props(styles.pluginRow, settingsSurface.pressableLine)}
    >
      <button type="button" onClick={() => onOpenDetail()} {...stylex.props(styles.pluginRowMain)}>
        <PluginAppTile manifest={manifest} enabled={isEnabled} />
        <div {...stylex.props(styles.cardBody)}>
          <div {...stylex.props(styles.cardTitleRow)}>
            <span {...stylex.props(styles.cardTitle, !isEnabled && styles.cardTitleMuted)}>
              {manifest.title}
            </span>
            <PluginStagePill stage={manifest.stage} />
            {!isWorkspaceClient && (isFailedPhase || isTransitionPhase) && phase ? (
              <PluginPhaseBadge phase={phase} />
            ) : null}
            {unifiedMachineStatusPill}
          </div>

          {description ? <p {...stylex.props(styles.cardDescription)}>{description}</p> : null}

          <div {...stylex.props(styles.cardMetaRow)}>
            {author ? (
              <>
                <PluginAuthorMeta author={author} />
                <span aria-hidden="true" {...stylex.props(styles.metaDot)}>
                  ·
                </span>
              </>
            ) : null}
            <span {...stylex.props(styles.tabularVersion)}>v{manifest.version}</span>
            <span aria-hidden="true" {...stylex.props(styles.metaDot)}>
              ·
            </span>
            <span>{capSummary}</span>
            {showMachineBadge && !isWorkspaceClient ? (
              <>
                <span aria-hidden="true" {...stylex.props(styles.metaDot)}>
                  ·
                </span>
                <Badge data-plugin-machine-badge={entry.machineId} tone="neutral">
                  {row.machineName ?? entry.machineId}
                </Badge>
              </>
            ) : null}
          </div>
        </div>
      </button>

      <div {...stylex.props(styles.cardActions)}>
        {showSetupCta ? (
          <Button
            type="button"
            variant="secondary"
            size="small"
            disabled={pluginSafeMode() || toggleBusy}
            onClick={() => onOpenDetail('enable', singleUnifiedSetupMachine?.selectionId)}
          >
            {t('settings.plugins.setUpAction', 'Set up')}
          </Button>
        ) : hasSettingsAffordance ? (
          <Button
            type="button"
            variant="ghost"
            size="small"
            icon
            aria-label={t('settings.plugins.openPreferencesFor', 'Configure {{title}}', {
              title: manifest.title,
            })}
            onClick={() => onOpenDetail()}
          >
            <SlidersHorizontal
              strokeWidth={1.75}
              absoluteStrokeWidth
              aria-hidden="true"
              {...stylex.props(styles.configureIcon)}
            />
          </Button>
        ) : null}
        <Switch
          data-plugin-host-switch={entry.pluginId}
          checked={isEnabled}
          disabled={switchDisabled}
          aria-label={t('settings.plugins.togglePlugin', 'Enable {{title}}', {
            title: manifest.title,
          })}
          onCheckedChange={onToggleHost}
        />
      </div>
    </article>
  );
}
