import { useMemo, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { ArrowLeft, ChevronDown, ChevronRight, Search, X } from 'lucide-react';
import { Alert } from '@lody/ui/alert';
import { Badge } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { Switch } from '@lody/ui/switch';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, duration, ease, focus, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import type { MachineId } from '@lody/shared';
import { normalizePluginAuthor, type PluginManifest } from '@lody/shared/plugins/manifest-schema';
import { useVisibleMachineMetas } from '@/hooks/use-visible-machine-metas';
import { runConfirmedAction } from '@/lib/run-confirmed-action';
import {
  activatePluginTheme,
  deactivatePluginTheme,
  isPluginThemeActive,
  subscribePluginPalette,
} from '../../plugins/appearance';
import {
  isBuiltinClientDigest,
  localizeBuiltinClientManifest,
  resolveLocalizedPluginDescription,
} from '../../plugins/builtins/manifest-text';
import { clientDiagnostics } from '../../plugins/client-diagnostics';
import {
  useWorkspaceClientPlugins,
  type ClientCatalogInstallation,
} from '../../plugins/client-host-provider';
import { pluginSafeMode } from '../../plugins/safe-mode';
import { PluginSecretEditorProvider } from '../../plugins/settings-fields';
import { PluginInstallationSettings } from '../../plugins/shell-surfaces';
import { CompactRow, CompactSection, SettingsEmptyList } from './compact-layout';
import {
  doesPluginMachineRowNeedSetup,
  formatPluginCapabilitySummary,
  isPluginHostSwitchDisabled,
  isPluginRowEnabled,
  PluginAppTile,
  PluginAuthorMeta,
  PluginCatalogCard,
  PluginStagePill,
  type ResolvedPluginRow,
} from './plugin-catalog-card';
import {
  isPluginFailedPhase,
  isPluginTransitionPhase,
  MachinePluginInspectorSection,
  PluginPhaseBadge,
  resolvePluginPhase,
  type PluginInspection,
} from './plugin-lifecycle-inspector';
import { WorkflowApproval } from './plugin-workflow-approval';
import {
  SettingsPageBreadcrumb,
  SettingsPageLead,
  useInSettingsPane,
} from './settings-page-header';
import { settingsSurface } from './surface';
import { WorkflowSharingSetting } from './workflow-sharing-setting';

type InspectionOverride = {
  baseline: ClientCatalogInstallation['inspection'];
  current: NonNullable<ClientCatalogInstallation['inspection']>;
};

export type PluginsSettingsProps = {
  pluginId?: string;
  page?: string;
  machineId?: string;
  onBack?: () => void;
};

export interface GroupedPluginRow {
  readonly primaryRow: ResolvedPluginRow;
  readonly machineRows: readonly ResolvedPluginRow[];
}

/**
 * Projects workspace catalog rows into unified extension cards when `machineId`
 * is not scoped (`MachinePluginSettings` stays ungrouped):
 * 1. Workspace-only built-ins (`0` daemon rows): 1 workspace card + switch.
 * 2. Two-half built-ins (`isBuiltinClientDigest(entry.digest)` + `>= 1` same-`pluginId`
 *    daemon rows): 1 unified card whose top-level switch toggles workspace UI only
 *    (surfacing `"Daemon active on N machine(s)"` when turned off while any daemon has
 *    `phase !== 'disabled'`, and drilling into unified `Machines` + single-owned-machine
 *    onboarding when turned on with disabled or `pending_configuration` daemon targets),
 *    preserving `specs/plugin-system.md` per-machine owner authorization.
 * 3. Machine-only daemon workflows (`0` compiled workspace rows): 1 card per machine
 *    with its machine badge.
 */
export function groupWorkspacePluginRows(
  rows: readonly ResolvedPluginRow[]
): readonly GroupedPluginRow[] {
  const builtinWorkspacePluginIds = new Set<string>();
  const machineRowsByPluginId = new Map<string, ResolvedPluginRow[]>();

  for (const row of rows) {
    if (row.entry.sourceKey === 'workspace' && isBuiltinClientDigest(row.entry.digest)) {
      builtinWorkspacePluginIds.add(row.entry.pluginId);
    } else if (row.entry.sourceKey !== 'workspace' && !isBuiltinClientDigest(row.entry.digest)) {
      const bucket = machineRowsByPluginId.get(row.entry.pluginId);
      if (bucket) bucket.push(row);
      else machineRowsByPluginId.set(row.entry.pluginId, [row]);
    }
  }

  const claimedWorkspaceIds = new Set<string>();
  const grouped: GroupedPluginRow[] = [];

  for (const row of rows) {
    const pluginId = row.entry.pluginId;
    if (
      row.entry.sourceKey === 'workspace' &&
      isBuiltinClientDigest(row.entry.digest) &&
      !claimedWorkspaceIds.has(pluginId)
    ) {
      claimedWorkspaceIds.add(pluginId);
      grouped.push({
        primaryRow: row,
        machineRows: machineRowsByPluginId.get(pluginId) ?? [],
      });
      continue;
    }
    if (
      row.entry.sourceKey !== 'workspace' &&
      !isBuiltinClientDigest(row.entry.digest) &&
      builtinWorkspacePluginIds.has(pluginId)
    ) {
      continue;
    }
    grouped.push({ primaryRow: row, machineRows: [] });
  }

  return grouped;
}

function isPluginGroupEnabled(group: GroupedPluginRow): boolean {
  return isPluginRowEnabled(group.primaryRow) || group.machineRows.some(isPluginRowEnabled);
}

const styles = stylex.create({
  pageStack: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[4],
    minWidth: 0,
  },
  backRow: {
    display: 'flex',
    alignItems: 'center',
  },
  toolbar: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
  },
  filterPills: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1],
    padding: '3px',
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: colors.trayBackground,
  },
  filterPill: {
    margin: 0,
    borderWidth: 0,
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
    height: '26px',
    paddingInline: space[3],
    borderRadius: radius.small,
    cornerShape: corner.shape,
    backgroundColor: {
      default: 'transparent',
      '@media (hover: hover)': {
        ':hover': `color-mix(in oklab, transparent, ${colors.label} 4%)`,
      },
    },
    color: colors.secondaryLabel,
    fontFamily: 'inherit',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 500,
    letterSpacing: text.controlTracking,
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    WebkitTapHighlightColor: 'transparent',
    outline: 'none',
    boxShadow: {
      default: 'none',
      ':focus-visible': `inset 0 0 0 ${focus.ringWidth} ${colors.accent}`,
    },
    transitionProperty: 'background-color, color, box-shadow',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  filterPillActive: {
    backgroundColor: {
      default: colors.trayRaised,
      '@media (hover: hover)': {
        ':hover': colors.trayRaised,
      },
    },
    color: colors.label,
    boxShadow: shadow.card,
  },
  filterCount: {
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.tertiaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  searchBox: {
    minWidth: '180px',
    flexGrow: { default: 1, '@media (min-width: 560px)': 0 },
    width: { default: '100%', '@media (min-width: 560px)': '220px' },
  },
  searchInput: {
    '::-webkit-search-cancel-button': { display: 'none' },
  },
  detailShell: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[4],
    minHeight: 0,
    minWidth: 0,
    flexGrow: 1,
  },
  detailHero: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: space[3],
    minWidth: 0,
  },
  detailHeroBody: {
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
  metaDot: {
    color: colors.tertiaryLabel,
    userSelect: 'none',
  },
  tabularVersion: {
    fontVariantNumeric: 'tabular-nums',
  },
  detailDescription: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  hostToggleBar: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[4],
    paddingBlock: space[3],
    paddingInline: space[4],
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 3.5%)`,
  },
  hostToggleText: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    minWidth: 0,
  },
  hostToggleTitle: {
    margin: 0,
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    fontWeight: 500,
    color: colors.label,
  },
  hostToggleHint: {
    margin: 0,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.secondaryLabel,
  },
  disabledNoticeBox: {
    paddingBlock: space[3],
    paddingInline: space[4],
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 2.5%)`,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  alertText: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.destructive,
  },
  clientDiagnosticsList: {
    margin: 0,
    paddingInlineStart: space[4],
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
    fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    overflowWrap: 'anywhere',
  },
  machineRowControls: {
    display: 'inline-flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[2],
  },
  machineExpandedPanel: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
    paddingInline: space[4],
    paddingTop: space[1],
    paddingBottom: space[4],
  },
});

function ExtensionThemeRow({
  entry,
  theme,
}: {
  entry: ClientCatalogInstallation;
  theme: NonNullable<PluginManifest['themes']>[number];
}) {
  const { t } = useTranslation();
  const [failed, setFailed] = useState(false);
  const active = useSyncExternalStore(
    subscribePluginPalette,
    () => isPluginThemeActive(entry, theme.id),
    () => false
  );
  return (
    <CompactRow
      label={theme.label}
      helper={
        failed ? (
          <span role="alert" {...stylex.props(styles.alertText)}>
            {t('settings.plugins.themeUnavailable')}
          </span>
        ) : (
          t('settings.plugins.themeWindowHelp')
        )
      }
    >
      <Switch
        checked={active}
        disabled={pluginSafeMode()}
        aria-label={theme.label}
        onCheckedChange={(next) => {
          try {
            if (!next) deactivatePluginTheme(entry, theme.id);
            else activatePluginTheme(entry, theme.id);
            setFailed(false);
          } catch {
            setFailed(true);
          }
        }}
      />
    </CompactRow>
  );
}

function UnifiedMachineRowItem({
  machineRow,
  autoOpenSetup,
  toggleBusy,
  onToggleMachine,
}: {
  machineRow: ResolvedPluginRow;
  autoOpenSetup: boolean;
  toggleBusy: boolean;
  onToggleMachine?: (machineRow: ResolvedPluginRow, nextChecked: boolean) => void;
}) {
  const { t } = useTranslation();
  const [prevAutoOpen, setPrevAutoOpen] = useState(autoOpenSetup);
  const [setupNonce, setSetupNonce] = useState(autoOpenSetup ? 1 : 0);
  const [manualOpen, setManualOpen] = useState<boolean | null>(null);

  if (autoOpenSetup !== prevAutoOpen) {
    setPrevAutoOpen(autoOpenSetup);
    if (autoOpenSetup) {
      setSetupNonce((n) => n + 1);
      setManualOpen(true);
    }
  }

  const defaultExpanded =
    setupNonce > 0 ||
    machineRow.phase === 'pending_configuration' ||
    isPluginFailedPhase(machineRow.phase) ||
    isPluginTransitionPhase(machineRow.phase) ||
    Boolean(machineRow.entry.workflowApproval);
  const expanded = manualOpen ?? defaultExpanded;
  const hasExpandableBody = Boolean(
    machineRow.activeInspection || machineRow.entry.workflowApproval
  );
  const machineIdKey = machineRow.entry.machineId ?? machineRow.entry.dev.machineId;
  const machineLabel = machineRow.machineName ?? machineIdKey;
  const machineEnabled = isPluginRowEnabled(machineRow);
  const machineSwitchDisabled = isPluginHostSwitchDisabled(machineRow, toggleBusy);

  return (
    <div data-plugin-machine-row={machineIdKey}>
      <CompactRow
        label={machineLabel}
        disabled={!machineRow.canControlMachine}
        helper={!machineRow.canControlMachine ? t('settings.plugins.localControl') : undefined}
      >
        <div {...stylex.props(styles.machineRowControls)}>
          {machineRow.phase ? (
            <PluginPhaseBadge
              phase={machineRow.phase}
              pid={machineRow.activeInspection?.pid}
            />
          ) : null}
          {hasExpandableBody ? (
            <Button
              type="button"
              size="small"
              variant="ghost"
              aria-expanded={expanded}
              data-plugin-machine-details={machineIdKey}
              onClick={() => setManualOpen(!expanded)}
            >
              {expanded ? (
                <ChevronDown size={14} strokeWidth={1.75} absoluteStrokeWidth aria-hidden="true" />
              ) : (
                <ChevronRight size={14} strokeWidth={1.75} absoluteStrokeWidth aria-hidden="true" />
              )}
              {t('settings.plugins.machineDetailsToggle', 'Details')}
            </Button>
          ) : null}
          <Switch
            data-plugin-machine-switch={machineIdKey}
            checked={machineEnabled}
            disabled={machineSwitchDisabled}
            aria-label={t(
              'settings.plugins.togglePluginOnMachine',
              'Enable {{title}} on {{machine}}',
              {
                title: machineRow.manifest.title,
                machine: machineLabel,
              }
            )}
            onCheckedChange={(nextChecked) => {
              if (nextChecked && doesPluginMachineRowNeedSetup(machineRow)) {
                setManualOpen(true);
                setSetupNonce((n) => n + 1);
                return;
              }
              onToggleMachine?.(machineRow, nextChecked);
            }}
          />
        </div>
      </CompactRow>

      {expanded && hasExpandableBody ? (
        <div {...stylex.props(styles.machineExpandedPanel)}>
          {machineRow.entry.workflowApproval ? (
            <WorkflowApproval entry={machineRow.entry} machineName={machineRow.machineName} />
          ) : null}
          {machineRow.activeInspection ? (
            <MachinePluginInspectorSection
              key={`${machineRow.selectionId}:${setupNonce}`}
              activeInspection={machineRow.activeInspection}
              machineId={machineRow.entry.dev.machineId}
              machineName={machineRow.machineName}
              machineVisible={machineRow.machineVisible}
              initialForm={setupNonce > 0 ? 'enable' : undefined}
              canControlMachine={machineRow.canControlMachine}
              performMachine={machineRow.performMachine}
              saveSecret={machineRow.saveSecret}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function PluginDetailBody({
  row,
  machineRows = [],
  page,
  workspacePages = true,
  initialForm,
  initialSetupMachineSelectionId,
  showMachineBadge = false,
  onToggleHost,
  toggleBusy,
  onToggleMachine,
  machineBusyIds,
}: {
  row: ResolvedPluginRow;
  machineRows?: readonly ResolvedPluginRow[];
  page?: string;
  workspacePages?: boolean;
  initialForm?: 'enable' | 'configure';
  initialSetupMachineSelectionId?: string;
  showMachineBadge?: boolean;
  onToggleHost: (nextChecked: boolean) => void;
  toggleBusy: boolean;
  onToggleMachine?: (machineRow: ResolvedPluginRow, nextChecked: boolean) => void;
  machineBusyIds?: Readonly<Record<string, boolean>>;
}) {
  const { t } = useTranslation();
  const {
    entry,
    manifest,
    activeInspection,
    canControlMachine,
    performMachine,
    saveSecret,
  } = row;
  const author = normalizePluginAuthor(manifest.author);
  const description = resolveLocalizedPluginDescription(manifest, t);
  const isWorkspaceClient = entry.sourceKey === 'workspace';
  const hasPairedMachines = isWorkspaceClient && machineRows.length > 0;
  const isEnabled = isPluginRowEnabled(row);
  const switchDisabled = isPluginHostSwitchDisabled(row, toggleBusy);

  return (
    <div {...stylex.props(styles.detailShell)}>
      <div {...stylex.props(styles.detailHero)}>
        <PluginAppTile manifest={manifest} enabled={isEnabled} large />
        <div {...stylex.props(styles.detailHeroBody)}>
          <div {...stylex.props(styles.cardTitleRow)}>
            <span {...stylex.props(styles.cardTitle)}>{manifest.title}</span>
            <PluginStagePill stage={manifest.stage} />
          </div>
          <div {...stylex.props(styles.cardMetaRow)}>
            {author ? (
              <>
                <PluginAuthorMeta author={author} interactiveLink />
                <span aria-hidden="true" {...stylex.props(styles.metaDot)}>
                  ·
                </span>
              </>
            ) : null}
            <span {...stylex.props(styles.tabularVersion)}>v{manifest.version}</span>
            <span aria-hidden="true" {...stylex.props(styles.metaDot)}>
              ·
            </span>
            <span>{formatPluginCapabilitySummary(manifest, t, hasPairedMachines)}</span>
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
      </div>

      {description ? <p {...stylex.props(styles.detailDescription)}>{description}</p> : null}

      <div {...stylex.props(styles.hostToggleBar)}>
        <div {...stylex.props(styles.hostToggleText)}>
          <p {...stylex.props(styles.hostToggleTitle)}>
            {isWorkspaceClient
              ? t('settings.plugins.hostToggleTitle', 'Enabled in workspace')
              : t('settings.plugins.hostMachineToggleTitle', 'Enabled on machine')}
          </p>
          <p {...stylex.props(styles.hostToggleHint)}>
            {isWorkspaceClient
              ? t(
                  'settings.plugins.hostToggleHint',
                  'Turning this off immediately unloads the extension and restores default host behavior.'
                )
              : t(
                  'settings.plugins.hostMachineToggleHint',
                  'Controls whether this workflow extension runs on the target machine.'
                )}
          </p>
        </div>
        <Switch
          data-plugin-detail-host-switch={entry.pluginId}
          checked={isEnabled}
          disabled={switchDisabled}
          aria-label={t('settings.plugins.togglePlugin', 'Enable {{title}}', {
            title: manifest.title,
          })}
          onCheckedChange={onToggleHost}
        />
      </div>

      {isWorkspaceClient && row.clientDiagnostics.length > 0 ? (
        <Alert.Root tone="warning" data-testid="plugin-client-diagnostics">
          <Alert.Title>{t('settings.plugins.diagnostics')}</Alert.Title>
          <Alert.Description>
            <ul data-text-selectable="" {...stylex.props(styles.clientDiagnosticsList)}>
              {row.clientDiagnostics.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </Alert.Description>
        </Alert.Root>
      ) : null}

      {hasPairedMachines ? (
        <CompactSection boxed title={t('settings.plugins.machinesHeading', 'Machines')}>
          {machineRows.map((machineRow) => (
            <UnifiedMachineRowItem
              key={machineRow.selectionId}
              machineRow={machineRow}
              autoOpenSetup={initialSetupMachineSelectionId === machineRow.selectionId}
              toggleBusy={Boolean(machineBusyIds?.[machineRow.selectionId])}
              onToggleMachine={onToggleMachine}
            />
          ))}
        </CompactSection>
      ) : null}

      {isWorkspaceClient && !entry.enabled ? (
        <div {...stylex.props(styles.disabledNoticeBox)}>
          {t(
            'settings.plugins.disabledNotice',
            'This extension is currently turned off. Enable it above to activate its features and configure preferences.'
          )}
        </div>
      ) : null}

      {entry.enabled && isWorkspaceClient && manifest.themes && manifest.themes.length > 0 ? (
        <CompactSection boxed title={t('settings.plugins.themesHeading', 'Themes')}>
          {manifest.themes.map((theme) => (
            <ExtensionThemeRow key={theme.id} entry={entry} theme={theme} />
          ))}
        </CompactSection>
      ) : null}

      {entry.enabled || isWorkspaceClient ? (
        <PluginInstallationSettings
          entry={entry}
          page={page}
          workspacePages={workspacePages}
          hideSingleTitle
        />
      ) : null}

      {entry.workflowApproval ? (
        <WorkflowApproval entry={entry} machineName={row.machineName} />
      ) : null}

      {!isWorkspaceClient && activeInspection ? (
        <MachinePluginInspectorSection
          activeInspection={activeInspection}
          machineId={entry.dev.machineId}
          machineName={row.machineName}
          machineVisible={row.machineVisible}
          initialForm={initialForm}
          canControlMachine={canControlMachine}
          performMachine={performMachine}
          saveSecret={saveSecret}
        />
      ) : null}
    </div>
  );
}

export function PluginsSettings(props: PluginsSettingsProps = {}) {
  const owner = useWorkspaceClientPlugins();
  if (!owner) return null;
  return (
    <PluginSecretEditorProvider>
      <WorkspacePluginsSettings {...props} owner={owner} />
    </PluginSecretEditorProvider>
  );
}

function WorkspacePluginsSettings({
  pluginId,
  page,
  machineId,
  onBack,
  owner,
}: PluginsSettingsProps & { owner: NonNullable<ReturnType<typeof useWorkspaceClientPlugins>> }) {
  const { t } = useTranslation();
  const inSettingsPane = useInSettingsPane();
  const [overrides, setOverrides] = useState<Record<string, InspectionOverride>>({});
  const { machines } = useVisibleMachineMetas({
    includeMachineFlock: false,
    syncMachineFlock: false,
  });
  const [busyIds, setBusyIds] = useState<Record<string, boolean>>({});
  const [filterMode, setFilterMode] = useState<'all' | 'enabled'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedPlugin, setSelectedPlugin] = useState<{
    selectionId: string;
    initialForm?: 'enable' | 'configure';
    setupMachineSelectionId?: string;
  } | null>(null);

  const catalogRevision = useSyncExternalStore(owner.subscribe, owner.snapshot, owner.snapshot);
  const diagRevision = useSyncExternalStore(
    clientDiagnostics.subscribe,
    clientDiagnostics.snapshot,
    clientDiagnostics.snapshot
  );

  const rows = useMemo<ResolvedPluginRow[]>(() => {
    void catalogRevision;
    void diagRevision;
    return owner
      .installations()
      .filter(
        (entry) =>
          (!pluginId || entry.pluginId === pluginId) &&
          (!machineId || entry.machineId === machineId)
      )
      .map((entry) => {
        const entryKey = JSON.stringify([entry.sourceKey, entry.pluginId, entry.digest]);
        const selectionId = JSON.stringify([entry.sourceKey, entry.pluginId]);
        const stored = overrides[entryKey];
        const rawInspection =
          stored && stored.baseline === entry.inspection ? stored.current : entry.inspection;
        const clientDiagLines = clientDiagnostics.read(entry);
        const manifest = localizeBuiltinClientManifest(entry, t);
        const activeInspection: PluginInspection | undefined = rawInspection
          ? {
              ...rawInspection,
              diagnostics: [...new Set([...rawInspection.diagnostics, ...clientDiagLines])],
              projectValues: entry.projectValues ?? rawInspection.projectValues,
              clientDigest: entry.digest || undefined,
              manifest,
            }
          : undefined;
        const phase = activeInspection ? resolvePluginPhase(activeInspection) : undefined;
        const canControlMachine = Boolean(entry.control && entry.dev.owner);
        const performMachine: ResolvedPluginRow['performMachine'] = async (
          action,
          changes,
          projectId
        ) => {
          const liveEntry = owner.findInstallation(entry.sourceKey, entry.pluginId);
          if (
            !liveEntry?.control ||
            liveEntry.digest !== entry.digest ||
            !liveEntry.dev.owner
          ) {
            throw Error('Extension control unavailable');
          }
          try {
            const next = await liveEntry.control(action, changes, projectId);
            setOverrides((prev) => ({
              ...prev,
              [entryKey]: { baseline: next, current: next },
            }));
            owner.applyMachineInspection(liveEntry.sourceKey, liveEntry.pluginId, next);
          } catch (err) {
            if (action !== 'inspect') {
              const refreshed = await liveEntry.control('inspect').catch(() => undefined);
              if (refreshed) {
                setOverrides((prev) => ({
                  ...prev,
                  [entryKey]: { baseline: refreshed, current: refreshed },
                }));
                owner.applyMachineInspection(liveEntry.sourceKey, liveEntry.pluginId, refreshed);
              }
            }
            throw err;
          }
        };
        const saveSecret: ResolvedPluginRow['saveSecret'] =
          entry.setSecret && entry.dev.owner
            ? async (fieldKey, value) => {
                const liveEntry = owner.findInstallation(entry.sourceKey, entry.pluginId);
                if (
                  !liveEntry?.setSecret ||
                  liveEntry.digest !== entry.digest ||
                  !liveEntry.dev.owner
                ) {
                  throw Error('Extension control unavailable');
                }
                const next = await liveEntry.setSecret(fieldKey, value);
                if (next) {
                  setOverrides((prev) => ({
                    ...prev,
                    [entryKey]: { baseline: next, current: next },
                  }));
                  owner.applyMachineInspection(liveEntry.sourceKey, liveEntry.pluginId, next);
                }
              }
            : undefined;
        return {
          entry,
          manifest,
          entryKey,
          selectionId,
          clientDiagnostics: clientDiagLines,
          activeInspection,
          phase,
          canControlMachine,
          machineName: machines.get(entry.machineId as MachineId)?.name,
          machineVisible: machines.has(entry.machineId as MachineId),
          performMachine,
          saveSecret,
        };
      });
  }, [catalogRevision, diagRevision, machineId, machines, overrides, owner, pluginId, t]);

  const displayGroups = useMemo<readonly GroupedPluginRow[]>(
    () =>
      machineId
        ? rows.map((primaryRow) => ({ primaryRow, machineRows: [] }))
        : groupWorkspacePluginRows(rows),
    [machineId, rows]
  );

  const showMachineBadge = !machineId;

  const handleMachineToggle = (machineRow: ResolvedPluginRow, nextChecked: boolean) => {
    const { manifest, selectionId, performMachine } = machineRow;
    setBusyIds((prev) => ({ ...prev, [selectionId]: true }));
    void runConfirmedAction(
      t,
      async () => {
        await performMachine(nextChecked ? 'enable' : 'disable');
      },
      {
        failureTitle: t('common.saveNamedFailed', { name: manifest.title }),
        offerRetry: false,
      }
    ).finally(() => setBusyIds((prev) => ({ ...prev, [selectionId]: false })));
  };

  const handleGroupHostToggle = (
    group: GroupedPluginRow,
    nextChecked: boolean,
    options?: { fromDetail?: boolean }
  ) => {
    const row = group.primaryRow;
    const { entry, manifest, selectionId } = row;
    if (entry.sourceKey === 'workspace') {
      if (nextChecked && !options?.fromDetail && group.machineRows.length > 0) {
        const attentionMachines = group.machineRows.filter(
          (m) => !isPluginRowEnabled(m) || m.phase === 'pending_configuration'
        );
        if (attentionMachines.length > 0) {
          const ownedSetupCandidates = attentionMachines.filter(
            (m) => m.canControlMachine && doesPluginMachineRowNeedSetup(m)
          );
          setSelectedPlugin({
            selectionId,
            setupMachineSelectionId:
              ownedSetupCandidates.length === 1
                ? ownedSetupCandidates[0]!.selectionId
                : undefined,
          });
        }
      }
      setBusyIds((prev) => ({ ...prev, [selectionId]: true }));
      void runConfirmedAction(
        t,
        async () => {
          await owner.setClientPluginEnabled(entry.pluginId, nextChecked);
        },
        {
          failureTitle: t('common.saveNamedFailed', { name: manifest.title }),
          offerRetry: false,
        }
      ).finally(() => setBusyIds((prev) => ({ ...prev, [selectionId]: false })));
      return;
    }
    if (nextChecked && doesPluginMachineRowNeedSetup(row)) {
      setSelectedPlugin({ selectionId, initialForm: 'enable' });
      return;
    }
    handleMachineToggle(row, nextChecked);
  };

  if (pluginId) {
    return (
      <div {...stylex.props(!machineId && settingsSurface.container, styles.pageStack)}>
        {onBack ? (
          inSettingsPane && !machineId ? (
            <SettingsPageBreadcrumb
              label={displayGroups[0]?.primaryRow.manifest.title ?? pluginId}
              onBack={onBack}
            />
          ) : (
            <div {...stylex.props(styles.backRow)}>
              <Button type="button" variant="ghost" size="small" onClick={onBack}>
                <ArrowLeft size={14} aria-hidden="true" /> {t('common.back', 'Back')}
              </Button>
            </div>
          )
        ) : null}
        {displayGroups.map((group) => (
          <PluginDetailBody
            key={group.primaryRow.selectionId}
            row={group.primaryRow}
            machineRows={group.machineRows}
            page={page}
            showMachineBadge={showMachineBadge}
            workspacePages={
              group.primaryRow.entry.sourceKey === 'workspace' ||
              !rows.some((r) => r.entry.sourceKey === 'workspace' && r.entry.enabled)
            }
            onToggleHost={(next) => handleGroupHostToggle(group, next, { fromDetail: true })}
            toggleBusy={Boolean(busyIds[group.primaryRow.selectionId])}
            onToggleMachine={handleMachineToggle}
            machineBusyIds={busyIds}
          />
        ))}
      </div>
    );
  }

  if (displayGroups.length === 0 && machineId) {
    return null;
  }

  const activeDetailGroup = selectedPlugin
    ? displayGroups.find((group) => group.primaryRow.selectionId === selectedPlugin.selectionId)
    : undefined;
  const handleBack = () => setSelectedPlugin(null);

  if (activeDetailGroup) {
    return (
      <div {...stylex.props(!machineId && settingsSurface.container, styles.pageStack)}>
        {inSettingsPane && !machineId ? (
          <SettingsPageBreadcrumb
            label={activeDetailGroup.primaryRow.manifest.title}
            onBack={handleBack}
          />
        ) : (
          <div {...stylex.props(styles.backRow)}>
            <Button type="button" variant="ghost" size="small" onClick={handleBack}>
              <ArrowLeft size={14} aria-hidden="true" /> {t('common.back', 'Back')}
            </Button>
          </div>
        )}
        <PluginDetailBody
          row={activeDetailGroup.primaryRow}
          machineRows={activeDetailGroup.machineRows}
          page={page}
          initialForm={selectedPlugin?.initialForm}
          initialSetupMachineSelectionId={selectedPlugin?.setupMachineSelectionId}
          showMachineBadge={showMachineBadge}
          onToggleHost={(next) =>
            handleGroupHostToggle(activeDetailGroup, next, { fromDetail: true })
          }
          toggleBusy={Boolean(busyIds[activeDetailGroup.primaryRow.selectionId])}
          onToggleMachine={handleMachineToggle}
          machineBusyIds={busyIds}
        />
      </div>
    );
  }

  const enabledCount = displayGroups.filter(isPluginGroupEnabled).length;
  const hasActiveFilter = filterMode !== 'all' || searchQuery.length > 0;
  const normalizedQuery = searchQuery.trim().toLowerCase();
  const visibleGroups = displayGroups.filter((group) => {
    if (filterMode === 'enabled' && !isPluginGroupEnabled(group)) return false;
    if (!normalizedQuery) return true;
    const manifest = group.primaryRow.manifest;
    const author = normalizePluginAuthor(manifest.author);
    const haystack = [
      manifest.id,
      manifest.title,
      manifest.description ?? '',
      manifest.stage ?? '',
      author?.name ?? '',
      group.primaryRow.machineName ?? '',
      ...group.machineRows.map((m) => m.machineName ?? ''),
    ]
      .join(' ')
      .toLowerCase();
    return haystack.includes(normalizedQuery);
  });

  const clientGroups = visibleGroups.filter(
    (group) => group.primaryRow.entry.sourceKey === 'workspace'
  );
  const machineGroups = visibleGroups.filter(
    (group) => group.primaryRow.entry.sourceKey !== 'workspace'
  );

  return (
    <div {...stylex.props(!machineId && settingsSurface.container, styles.pageStack)}>
      {!machineId ? (
        <SettingsPageLead>
          {t(
            'settings.plugins.lead',
            'Manage internal extensions, personal dogfood plugins, and machine workflow integrations.'
          )}
        </SettingsPageLead>
      ) : null}

      {displayGroups.length > 1 ? (
        <div {...stylex.props(styles.toolbar)}>
          <div
            role="group"
            aria-label={t('settings.plugins.filterLabel', 'Filter extensions')}
            {...stylex.props(styles.filterPills)}
          >
            <button
              type="button"
              aria-pressed={filterMode === 'all'}
              onClick={() => setFilterMode('all')}
              {...stylex.props(styles.filterPill, filterMode === 'all' && styles.filterPillActive)}
            >
              <span>{t('settings.plugins.filterAll', 'All')}</span>
              <span {...stylex.props(styles.filterCount)}>{displayGroups.length}</span>
            </button>
            <button
              type="button"
              aria-pressed={filterMode === 'enabled'}
              onClick={() => setFilterMode('enabled')}
              {...stylex.props(
                styles.filterPill,
                filterMode === 'enabled' && styles.filterPillActive
              )}
            >
              <span>{t('settings.plugins.filterEnabled', 'Enabled')}</span>
              <span {...stylex.props(styles.filterCount)}>{enabledCount}</span>
            </button>
          </div>

          <div {...stylex.props(styles.searchBox)}>
            <Input
              size="small"
              type="search"
              inputClassName={stylex.props(styles.searchInput).className}
              leading={
                <Search size={14} strokeWidth={1.75} absoluteStrokeWidth aria-hidden="true" />
              }
              trailing={
                searchQuery ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="mini"
                    icon
                    aria-label={t('common.clear', 'Clear')}
                    onClick={() => setSearchQuery('')}
                  >
                    <X size={12} strokeWidth={1.75} absoluteStrokeWidth aria-hidden="true" />
                  </Button>
                ) : null
              }
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.currentTarget.value)}
              placeholder={t('settings.plugins.searchPlaceholder', 'Search plugins…')}
              aria-label={t('settings.plugins.searchPlaceholder', 'Search plugins…')}
            />
          </div>
        </div>
      ) : null}

      {visibleGroups.length === 0 ? (
        <SettingsEmptyList
          action={
            hasActiveFilter ? (
              <Button
                type="button"
                size="small"
                variant="secondary"
                onClick={() => {
                  setFilterMode('all');
                  setSearchQuery('');
                }}
              >
                {t('settings.agent.machineTabs.filter.reset', 'Clear filter')}
              </Button>
            ) : undefined
          }
        >
          {t('settings.plugins.noMatchingPlugins', 'No plugins match the current filter.')}
        </SettingsEmptyList>
      ) : (
        <>
          {clientGroups.length > 0 ? (
            <CompactSection
              boxed
              title={
                machineGroups.length > 0
                  ? t('settings.plugins.clientSectionTitle', 'Workspace Extensions')
                  : undefined
              }
            >
              {clientGroups.map((group) => (
                <PluginCatalogCard
                  key={group.primaryRow.selectionId}
                  row={group.primaryRow}
                  machineRows={group.machineRows}
                  showMachineBadge={showMachineBadge}
                  toggleBusy={Boolean(busyIds[group.primaryRow.selectionId])}
                  onOpenDetail={(initialForm, setupMachineSelectionId) =>
                    setSelectedPlugin({
                      selectionId: group.primaryRow.selectionId,
                      initialForm,
                      setupMachineSelectionId,
                    })
                  }
                  onToggleHost={(next) => handleGroupHostToggle(group, next)}
                />
              ))}
            </CompactSection>
          ) : null}

          {machineGroups.length > 0 ? (
            <CompactSection
              boxed
              title={
                clientGroups.length > 0
                  ? t('settings.plugins.machineSectionTitle', 'Machine Workflows')
                  : undefined
              }
            >
              {machineGroups.map((group) => (
                <PluginCatalogCard
                  key={group.primaryRow.selectionId}
                  row={group.primaryRow}
                  machineRows={group.machineRows}
                  showMachineBadge={showMachineBadge}
                  toggleBusy={Boolean(busyIds[group.primaryRow.selectionId])}
                  onOpenDetail={(initialForm, setupMachineSelectionId) =>
                    setSelectedPlugin({
                      selectionId: group.primaryRow.selectionId,
                      initialForm,
                      setupMachineSelectionId,
                    })
                  }
                  onToggleHost={(next) => handleGroupHostToggle(group, next)}
                />
              ))}
            </CompactSection>
          ) : null}
        </>
      )}

      {!machineId ? <WorkflowSharingSetting /> : null}
    </div>
  );
}

export function MachinePluginSettings({ machineId }: { machineId: string }) {
  return <PluginsSettings machineId={machineId} />;
}
