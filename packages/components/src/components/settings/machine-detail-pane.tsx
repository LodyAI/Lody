import { MachinePluginSettings } from './plugin-inspector';
import type { ManagedDaemonUpdateStatus } from '@lody/shared';
import type { CloudMachineShape, CloudMachineSummary } from '@lody/cloud-api';
import { CloudMachineComputeSection } from './cloud-machine-compute-section';
import {
  CloudMachineSpecBadge,
  CloudMachineStatusIndicator,
} from '@/components/shared/cloud-machine-status';
import {
  buildCloudMachineDisplayInfo,
  formatCloudMachineDisplayStateLabel,
  formatCloudMachineProvisionStage,
  isErrorCloudMachineLifecycle,
  isProvisioningCloudMachineLifecycle,
} from '@/lib/cloud-machines';
import { MachineIdentityRestore } from './machine-identity-restore';
import { workspaceContentModeAtom } from '@/atoms/workspace-content-mode';
import { useWorkspaceFeature } from '@/hooks/use-workspace-feature';
import { MachineExecutionApprovals } from './machine-execution-approvals';
import { useAgentManagementReason } from '@/hooks/use-agent-management-reason';
import {
  WorkspaceFeatureNotice,
  WorkspaceFeatureReasonNotice,
} from '@/components/workspace-feature-notice';
import { text as uiText } from '@lody/ui/tokens/scales.stylex';
import { useMemo, useRef, useState, type ReactNode } from 'react';
import { useAtomValue } from 'jotai';
import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import {
  type AcpSessionMonitorSnapshot,
  type AgentConfigMeta,
  type MachineId,
  type MachineMonitorSnapshot,
  type MachineViewMeta,
  type ProviderSetupTask,
  type SessionMeta,
} from '@lody/shared';
import { AgentIcon } from '@/components/icons/agent-icon';
import { sessionMetaCacheAtom } from '@/atoms/doc-meta';
import { localCliStartingAtom, localMachineIdAtom } from '@/atoms/local-probe';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { currentWorkspaceIdAtom } from '@/atoms/workspace-context';
import { useMachineAcpBinaryActions } from '@/hooks/use-machine-acp-binary-actions';
import { listAvailableAddableProviders, type AgentConfigFormData } from './agent-config-dialog';
import {
  Activity,
  ArrowLeft,
  Bot,
  ChevronUp,
  Download,
  Laptop,
  LogOut,
  MoreHorizontal,
  Pencil,
  Plus,
  RotateCcw,
  Unplug,
  UserRound,
  Users,
} from 'lucide-react';
import { Spinner } from '@lody/ui/spinner';
import { Badge } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { Switch } from '@lody/ui/switch';
import { Menu } from '@/ui/menu';
import { AlertDialog } from '@/ui/dialog';
import { Tooltip } from '@lody/ui/tooltip';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space } from '@lody/ui/tokens/scales.stylex';
import { useIsMobile } from '@/hooks/use-mobile';
import { duplicateMachineIdsAtom } from '@/atoms/presence';
import { useMachineOnlineStatus, useRealOnlineMachineIds } from '@/hooks/use-machine-online-status';
import { useOpenSettings } from '@/hooks/use-open-settings';
import { useMachineActionState } from '@/hooks/use-machine-action-state';
import { MobileSettingsDetailHeader } from '@/components/mobile/mobile-settings-layout';
import { MobileSettingsSection } from '@/components/mobile/mobile-settings-row';
import { ProviderRow, type ProviderRefreshHandler } from './provider-row';
import { ProviderSetupRow } from './provider-setup-row';
import { DeviceResourceMonitor } from './device-resource-monitor';
import {
  CompactRow,
  CompactSection,
  SettingsEmptyList,
  settingsRecordsCard,
} from './compact-layout';
import {
  SettingsPageActions,
  SettingsPageBreadcrumb,
  SettingsPageLead,
  useInSettingsPane,
} from './settings-page-header';
import { settingsSurface as surface } from './surface';
import type { MachineMonitorViewState } from '@/hooks/use-machine-monitor';
import {
  WorkspaceMachineAccordionSummary,
  WorkspaceMachineOwnerAvatar,
  type WorkspaceMachineAccordionMeta,
} from './workspace-machine-accordion';
import { useVisibleSettingsTabs } from './settings-tabs';

const MONO = 'var(--font-mono, ui-monospace, monospace)';

const styles = stylex.create({
  quietLine: {
    margin: 0,
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
    textAlign: 'center',
  },
  wallSection: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: space[3],
    paddingTop: space[8],
  },
  wall: {
    display: 'flex',
    flexWrap: 'wrap',
    justifyContent: 'center',
    gap: space[1],
    maxWidth: '560px',
  },
  wallMark: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
    width: '24px',
    height: '24px',
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 4%)`,
    color: colors.secondaryLabel,
  },
  wallGlyph: { width: '14px', height: '14px' },
  readOnlyAgents: { margin: 0, padding: 0, paddingInline: space[3], listStyle: 'none' },
  readOnlyAgent: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
    paddingBlock: space[2],
    overflowWrap: 'anywhere',
  },
  icon12: { width: '12px', height: '12px', flexShrink: 0 },
  icon14: { width: '14px', height: '14px', flexShrink: 0 },
  /** A glyph in a box that sizes it — a menu row's leading box, a badge's. */
  iconFill: { width: '100%', height: '100%' },
  mono: { fontFamily: MONO },
  /** The section's card sits in from the pane's edge unless the caller is already inset. */
  inset: { paddingInline: space[4] },
  /** One line of a list: every line but the first is ruled from the one above. */
  line: { minWidth: 0 },
  empty: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: space[3],
    paddingInline: space[6],
    paddingBlock: space[8],
    textAlign: 'center',
  },
  emptyIcon: { width: '24px', height: '24px', color: colors.tertiaryLabel },
  emptyCopy: {
    margin: 0,
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
  },
  pane: {
    display: 'flex',
    flexDirection: 'column',
    width: '100%',
    minWidth: 0,
    minHeight: 0,
    height: '100%',
  },
  paneInAccordion: { height: 'auto' },
  header: { paddingInline: space[4], paddingBlock: space[3] },
  headerCompact: { paddingBlock: space[2] },
  /**
   * The accordion's own header stays in view while its body scrolls. It is the
   * card's top, so it takes the card's fill and no rule under it.
   */
  headerSticky: {
    position: 'sticky',
    top: 0,
    zIndex: 20,
    backgroundColor: colors.elevatedBackground,
    borderStartStartRadius: radius.large,
    borderStartEndRadius: radius.large,
    cornerShape: corner.shape,
  },
  toolbar: { display: 'flex', alignItems: 'center', gap: space[2], minWidth: 0 },
  statusDot: {
    flexShrink: 0,
    width: '10px',
    height: '10px',
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: colors.tertiaryLabel,
  },
  statusDotSmall: { width: '8px', height: '8px', marginInline: space[1] },
  statusDotOnline: {
    backgroundColor: colors.success,
    boxShadow: `0 0 0 4px color-mix(in oklab, ${colors.success} 20%, transparent)`,
  },
  titleGroup: { display: 'contents' },
  titleGroupMobile: {
    display: 'flex',
    flexGrow: 1,
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: 0,
  },
  renameInput: { flexGrow: 1 },
  title: {
    minWidth: 0,
    margin: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: uiText.bodySize,
    lineHeight: uiText.bodyLeading,
    fontWeight: 400,
    color: colors.label,
  },
  titleMobile: {
    fontSize: uiText.headlineSize,
    lineHeight: uiText.headlineLeading,
    letterSpacing: uiText.headingTracking,
    textAlign: 'center',
  },
  ping: { display: 'flex', flexShrink: 0, alignItems: 'center', gap: space[1.5] },
  pushEnd: { marginInlineStart: 'auto' },
  latency: {
    fontFamily: MONO,
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    fontVariantNumeric: 'tabular-nums',
    color: colors.secondaryLabel,
  },
  share: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    gap: space[2],
    marginInlineStart: 'auto',
    paddingInlineStart: space[2],
  },
  shareLabel: {
    whiteSpace: 'nowrap',
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
  },
  /** Between the management actions and the destructive ones: one structural line. */
  groupRule: {
    flexShrink: 0,
    width: '1px',
    height: '16px',
    marginInline: '2px',
    backgroundColor: colors.separator,
  },
  /** Keeps the tooltip reachable over a disabled button, which takes no pointer. */
  tooltipAnchor: { display: 'inline-flex', flexShrink: 0 },
  switchInMenu: { pointerEvents: 'none' },
  metaRow: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[1.5],
    marginTop: space[1.5],
  },
  metaRowMobile: {
    marginTop: 0,
    paddingInline: space[4],
    paddingBlock: space[1],
  },
  summaryRow: { display: 'flex', marginTop: space[1.5] },
  update: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    marginTop: space[3],
  },
  updateNested: { marginTop: 0 },
  updateText: { minWidth: 0 },
  updateActions: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: space[2],
    marginInlineStart: 'auto',
  },
  updateTitle: {
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.label,
  },
  updateVersion: {
    fontFamily: MONO,
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    fontVariantNumeric: 'tabular-nums',
    color: colors.secondaryLabel,
  },
  body: { flexGrow: 1, minHeight: 0, overflowY: 'auto' },
  bodyInAccordion: { overflowY: 'visible' },

  /** Nested desktop machine detail (Option B): breadcrumb + calm hero + 3 sub-tabs. */
  nestedPane: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[4],
    width: '100%',
    minWidth: 0,
  },
  nestedBackRow: { display: 'flex', alignItems: 'center' },
  nestedBackBtn: { marginInlineStart: `calc(-1 * ${space[2]})` },
  nestedHero: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: space[3],
  },
  nestedHeroMain: { display: 'flex', flexDirection: 'column', gap: space[1], minWidth: 0 },
  nestedTitleRow: { display: 'flex', alignItems: 'center', gap: space[2], minWidth: 0 },
  nestedTitle: {
    margin: 0,
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: uiText.titleSize,
    fontWeight: 600,
    lineHeight: uiText.titleLeading,
    letterSpacing: uiText.headingTracking,
    color: colors.label,
  },
  nestedMeta: {
    margin: 0,
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[1.5],
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
  },
  nestedHeroActions: { display: 'flex', flexShrink: 0, alignItems: 'center', gap: space[2] },
  nestedPingOk: {
    color: {
      default: `color-mix(in oklab, ${colors.success} 82%, ${colors.label})`,
      ':disabled': colors.secondaryLabel,
    },
    backgroundColor: {
      default: `color-mix(in oklab, ${colors.raisedBackground} 90%, ${colors.success})`,
      ':hover': `color-mix(in oklab, ${colors.raisedBackground} 84%, ${colors.success})`,
    },
    fontVariantNumeric: 'tabular-nums',
  },
  /** One continuous page: every block is set apart by the same page gap. */
  nestedTabBody: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[6],
    minWidth: 0,
  },
});

export type MachineProvidersSectionProps = {
  machine: MachineViewMeta;
  /** Names who can manage the machine's Agents when this account cannot. */
  ownerName?: string | null;
  configs: AgentConfigMeta[];
  setups?: ProviderSetupTask[];
  onAddConfig: () => void;
  onEditConfig: (config: AgentConfigMeta) => void | Promise<void>;
  onDeleteConfig?: (config: AgentConfigMeta) => Promise<void>;
  onRefreshConfig?: ProviderRefreshHandler;
  onRetrySetup?: (setup: ProviderSetupTask) => Promise<void>;
  onDeleteSetup?: (setup: ProviderSetupTask) => Promise<void>;
  /** Desktop pills content is flush with the title — no extra horizontal inset. */
  flush?: boolean;
  variant?: 'default' | 'mobile-list';
  /**
   * The providers alone, as one card of compact rows: the page that holds them
   * names them and carries the add action in its own header.
   */
  bare?: boolean;
  /** Opens the add dialog straight on one provider, from the "available" list. */
  onAddProvider?: (initialForm: Partial<AgentConfigFormData>) => void;
  /** Quiet action opening Lody Agent setup when not yet configured on this machine. */
  onSetupLodyAgent?: () => void;
};

/** "Agent Provider" list + add button — shared by the mobile detail pane and the
 *  desktop Agents tab. */
function SupportedMachineProvidersSection({
  machine,
  configs,
  setups = [],
  onAddConfig,
  onEditConfig,
  onDeleteConfig,
  onRefreshConfig,
  onRetrySetup,
  onDeleteSetup,
  flush = false,
  variant = 'default',
  bare = false,
  onAddProvider,
  onSetupLodyAgent,
}: MachineProvidersSectionProps) {
  const { t } = useTranslation();
  const usageByConfig = useProviderUsage(machine.id, bare);
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const localId = useAtomValue(localMachineIdAtom);
  const starting = useAtomValue(localCliStartingAtom);
  const online = useRealOnlineMachineIds();
  const reachable = machine.id === localId ? !starting : online.has(machine.id);
  const { checkBinaryStatus, installBinary } = useMachineAcpBinaryActions(runtime, workspaceId);
  const addButton = (
    <Tooltip.Root>
      <Tooltip.Trigger
        render={
          <Button
            variant="ghost"
            size="small"
            icon
            onClick={onAddConfig}
            aria-label={t('settings.agent.provider.addProvider', 'Add provider')}
          >
            <Plus {...stylex.props(styles.icon14)} />
          </Button>
        }
      />
      <Tooltip.Content>{t('settings.agent.provider.addProvider', 'Add provider')}</Tooltip.Content>
    </Tooltip.Root>
  );
  const hasSorbet =
    configs.some((config) => config.cliType === 'builtin' && config.agentType === 'sorbet') ||
    setups.some(
      (setup) => setup.config.cliType === 'builtin' && setup.config.agentType === 'sorbet'
    );
  const setupLodyAgentButton =
    onSetupLodyAgent && !hasSorbet ? (
      <Button
        type="button"
        variant="ghost"
        size="small"
        data-testid="machine-providers-setup-lody-agent"
        onClick={onSetupLodyAgent}
      >
        <AgentIcon
          cliType="builtin"
          agentType="sorbet"
          className={stylex.props(styles.icon14).className}
        />
        {t('chat.cliHint.setupLodyAgent', 'Set up Lody Agent')}
      </Button>
    ) : null;
  const headerActions = setupLodyAgentButton ? (
    <>
      {setupLodyAgentButton}
      {addButton}
    </>
  ) : (
    addButton
  );

  // A setup publishes its config under the same id, and the two briefly coexist
  // (the daemon deletes a queued setup whose config already exists). Prefixed
  // keys keep those siblings distinct: a duplicate key leaves React unable to
  // remove the setup row, which then lingers as a stale "waiting" row.
  const providerLines = [
    ...setups.map((setup) => (
      <ProviderSetupRow
        key={`setup:${setup.id}`}
        setup={setup}
        machine={machine}
        onRetry={onRetrySetup ?? (async () => undefined)}
        onDelete={onDeleteSetup ?? (async () => undefined)}
      />
    )),
    ...configs.map((config) => (
      <ProviderRow
        key={`config:${config.id}`}
        config={config}
        machine={machine}
        onEdit={onEditConfig}
        onDelete={onDeleteConfig}
        onRefresh={onRefreshConfig}
        onCheckBinaryStatus={reachable && runtime && workspaceId ? checkBinaryStatus : undefined}
        onInstallBinary={reachable && runtime && workspaceId ? installBinary : undefined}
        variant={bare ? 'card' : 'list'}
        usage={bare ? (usageByConfig.get(config.id) ?? EMPTY_USAGE) : undefined}
      />
    )),
  ];

  if (bare) {
    if (configs.length === 0 && setups.length === 0) {
      // An empty machine's page is what it could run, each one click from the
      // dialog opened on it.
      return onAddProvider ? (
        <AvailableProviders
          machineName={machine.name || machine.id}
          configs={configs}
          onAdd={(initialForm) => {
            if (
              initialForm.cliType === 'builtin' &&
              initialForm.agentType === 'sorbet' &&
              onSetupLodyAgent
            ) {
              onSetupLodyAgent();
              return;
            }
            onAddProvider(initialForm);
          }}
        />
      ) : (
        <SettingsEmptyList>
          {t('settings.agent.provider.empty', 'No providers on this machine yet.')}
        </SettingsEmptyList>
      );
    }
    return (
      <div {...stylex.props(settingsRecordsCard)}>
        {providerLines.map((line, index) => (
          <div key={line.key} {...stylex.props(surface.line, index > 0 && surface.lineRuled)}>
            {line}
          </div>
        ))}
      </div>
    );
  }

  if (variant === 'mobile-list') {
    return (
      <MobileSettingsSection
        title={t('settings.agent.provider.title', 'Agent Provider')}
        actions={headerActions}
      >
        {configs.length === 0 && setups.length === 0 ? (
          <EmptyProviders onAdd={onAddConfig} />
        ) : (
          providerLines.map((line, index) => (
            <div key={line.key} {...stylex.props(styles.line, index > 0 && surface.lineRuled)}>
              {line}
            </div>
          ))
        )}
      </MobileSettingsSection>
    );
  }

  // The providers are one list of records, so one card of ruled rows, even on
  // the flat pane: a provider is a row of it, not a card.
  return (
    <div {...stylex.props(!flush && styles.inset)}>
      <CompactSection
        title={t('settings.agent.provider.title', 'Agent Provider')}
        actions={headerActions}
        boxed
      >
        {configs.length === 0 && setups.length === 0 ? (
          <EmptyProviders onAdd={onAddConfig} />
        ) : (
          providerLines
        )}
      </CompactSection>
    </div>
  );
}

export type MachineDetailPaneProps = {
  mode?: 'agents' | 'devices';
  readOnly?: boolean;
  showReadOnlyBadge?: boolean;
  machine: MachineViewMeta;
  configs: AgentConfigMeta[];
  setups?: ProviderSetupTask[];
  isOwn: boolean;
  isLocal: boolean;
  ownerName: string | null;
  sharedWithTeam: boolean;
  canDelete: boolean;
  onRename: (machineId: MachineId, newName: string) => Promise<void>;
  onDelete: (machine: MachineViewMeta) => Promise<void>;
  onSharedWithTeamChange?: (machineId: MachineId, sharedWithTeam: boolean) => Promise<void>;
  onAddConfig: () => void;
  onEditConfig: (config: AgentConfigMeta) => void | Promise<void>;
  onDeleteConfig?: (config: AgentConfigMeta) => Promise<void>;
  onRefreshConfig?: ProviderRefreshHandler;
  onRetrySetup?: (setup: ProviderSetupTask) => Promise<void>;
  onDeleteSetup?: (setup: ProviderSetupTask) => Promise<void>;
  onPing?: (machineId: MachineId) => Promise<number>;
  daemonUpdate?: { currentVersion: string; latestVersion: string };
  onRestartDaemon?: (machineId: MachineId) => Promise<void>;
  daemonUpdateStatus?: ManagedDaemonUpdateStatus | null;
  onUpgradeDaemon?: (
    machineId: MachineId,
    targetVersion: string,
    switchPolicy?: 'when-idle' | 'immediate'
  ) => Promise<void>;
  onRestoreIdentity?: (source: MachineId, target: MachineId) => Promise<void>;
  restoreIdentityCandidates?: MachineViewMeta[];
  canRevokeCredentials?: boolean;
  /** Runs after the confirm dialog has closed; the callback surfaces its own failure once. */
  onRevokeCredentials?: () => Promise<void>;
  monitorSnapshot?: MachineMonitorSnapshot | null;
  monitorState?: MachineMonitorViewState;
  monitorSessionMetas?: readonly SessionMeta[];
  onOpenMonitorSession?: (session: AcpSessionMonitorSnapshot, meta?: SessionMeta) => void;
  onTerminateMonitorSession?: (session: AcpSessionMonitorSnapshot) => Promise<void>;
  /** Extra owner-only information shown below the resource monitor. */
  footer?: ReactNode;
  /** Desktop nested detail view (Option B): renders ← Machines breadcrumb + 3 sub-tabs. */
  onBack?: () => void;
  /** The machine's connected folders and agents, under the resource monitor. */
  accessContent?: ReactNode;
  /** Optional externally tracked Ping latency (shared with the Fleet List row). */
  initialPingLatencyMs?: number | null;
  onPingLatencyChange?: (machineId: MachineId, latencyMs: number) => void;
  /** Desktop Machines embeds the detail directly below its full-width accordion row. */
  accordion?: {
    meta: WorkspaceMachineAccordionMeta;
    onCollapse: () => void;
    /** The accordion list owns the stable summary row and mounts this pane as its body. */
    headerRenderedExternally?: boolean;
  };
  cloudMachine?: CloudMachineSummary | null;
  cloudMachineControlsEnabled?: boolean;
  cloudAllowedShapes?: readonly CloudMachineShape[];
  isRealOnline?: boolean;
  isCloudWaking?: boolean;
  onWakeCloudMachine?: (lodyMachineId: string) => Promise<void>;
  onSleepCloudMachine?: (lodyMachineId: string) => Promise<void>;
  onUpdateCloudMachineSpec?: (lodyMachineId: string, shape: CloudMachineShape) => Promise<void>;
  onRetryCloudMachineProvision?: (cloudMachine: CloudMachineSummary) => Promise<void>;
  onRemoveCloudMachine?: (lodyMachineId: string) => Promise<void>;
};

function SupportedMachineDetailPane(props: MachineDetailPaneProps) {
  const {
    machine,
    mode = 'agents',
    readOnly = false,
    showReadOnlyBadge,
    configs,
    setups = [],
    isOwn,
    isLocal,
    ownerName,
    sharedWithTeam,
    canDelete,
    onRename,
    onDelete,
    onSharedWithTeamChange,
    onAddConfig,
    onEditConfig,
    onDeleteConfig,
    onRefreshConfig,
    onRetrySetup,
    onDeleteSetup,
    onPing,
    daemonUpdate,
    onRestartDaemon,
    daemonUpdateStatus,
    onUpgradeDaemon,
    canRevokeCredentials = false,
    onRevokeCredentials,
    monitorSnapshot = null,
    monitorState = 'disabled',
    monitorSessionMetas = [],
    onOpenMonitorSession,
    onTerminateMonitorSession,
    footer,
    onBack,
    accessContent,
    initialPingLatencyMs = null,
    onPingLatencyChange,
    accordion,
    cloudMachine = null,
    cloudMachineControlsEnabled = false,
    cloudAllowedShapes,
    isRealOnline,
    isCloudWaking = false,
    onWakeCloudMachine,
    onSleepCloudMachine,
    onUpdateCloudMachineSpec,
    onRetryCloudMachineProvision,
    onRemoveCloudMachine,
  } = props;
  const { t } = useTranslation();
  const { openSettings } = useOpenSettings();
  const contentMode = useAtomValue(workspaceContentModeAtom);
  const ordinarySharing =
    !contentMode?.descriptor ||
    !('contentMode' in contentMode.descriptor) ||
    contentMode.descriptor.contentMode !== 'e2ee';
  const isMobile = useIsMobile();
  const inSettingsPane = useInSettingsPane();
  const hasDuplicate = useAtomValue(duplicateMachineIdsAtom).has(machine.id);
  const monitoredOnline = useMachineOnlineStatus(machine.id) === 'online';
  // The accordion list already owns the workspace-wide presence snapshot. Reuse
  // it so collapsing and expanding a row cannot briefly change the status dot.
  const isOnline = accordion ? accordion.meta.isOnline : monitoredOnline;
  const effectiveRpcOnline = cloudMachine ? (isRealOnline ?? false) : isOnline;
  const cloudDisplay = cloudMachine
    ? buildCloudMachineDisplayInfo({
        cloudMachine,
        isRealOnline: isRealOnline ?? false,
        isWaking: isCloudWaking,
      })
    : null;
  const activeCloudSessionCount = monitorSnapshot
    ? monitorSnapshot.sessions.length
    : monitorSessionMetas.filter(
        (m) =>
          m.machineId === machine.id &&
          (m.status?.type === 'running' ||
            m.status?.type === 'requestPermission' ||
            m.status?.type === 'initializing')
      ).length;

  const offlineSettingsActions = !cloudMachine ? (
    <>
      <Button
        type="button"
        variant="secondary"
        size="small"
        onClick={() => openSettings('agents', { machineId: machine.id })}
      >
        {t('settings.machines.viewAiProviders', 'View AI Providers')}
      </Button>
      <Button
        type="button"
        variant="secondary"
        size="small"
        onClick={() => openSettings('projects', { machineId: machine.id })}
      >
        {t('settings.machines.viewProjects', 'View projects')}
      </Button>
    </>
  ) : null;

  const trackedOnPing = useMemo(
    () =>
      onPing
        ? async (machineId: MachineId) => {
            const latency = await onPing(machineId);
            onPingLatencyChange?.(machineId, latency);
            return latency;
          }
        : undefined,
    [onPing, onPingLatencyChange]
  );

  const {
    renaming,
    setRenaming,
    renameDraft,
    setRenameDraft,
    renameSaving,
    inputRef,
    commitRename,
    sharing,
    effectiveShared,
    handleSharedToggle,
    deleteOpen,
    setDeleteOpen,
    deleting,
    handleDelete,
    pinging,
    pingLatencyMs,
    handlePing,
    restartingDaemon,
    upgradingDaemon,
    handleRestartDaemon,
    handleUpgradeDaemon,
  } = useMachineActionState({
    machine,
    sharedWithTeam,
    daemonUpdate,
    onRename,
    onDelete,
    onSharedWithTeamChange,
    onPing: trackedOnPing,
    onRestartDaemon,
    onUpgradeDaemon,
  });
  const effectivePingLatencyMs = pingLatencyMs ?? initialPingLatencyMs;
  const peopleSettingsVisible = useVisibleSettingsTabs().some((tab) => tab.id === 'people');
  const pendingRenameRef = useRef(false);
  const [revokeOpen, setRevokeOpen] = useState(false);
  const [revoking, setRevoking] = useState(false);

  const isCloudPendingOrError = Boolean(
    cloudMachine &&
    (isProvisioningCloudMachineLifecycle(cloudMachine.lifecycleState) ||
      isErrorCloudMachineLifecycle(cloudMachine.lifecycleState))
  );
  const manageableOwnMachine = isOwn && !readOnly && !isCloudPendingOrError;
  const isNestedDesktopView = !isMobile && mode === 'devices' && !!onBack;
  const shareControlVisible =
    !isMobile && !renaming && manageableOwnMachine && ordinarySharing && !!onSharedWithTeamChange;
  const restartVisible =
    !isMobile && !renaming && !readOnly && !isCloudPendingOrError && !!onRestartDaemon;
  const revokeVisible =
    !isMobile &&
    !renaming &&
    !readOnly &&
    !isCloudPendingOrError &&
    canRevokeCredentials &&
    !!onRevokeCredentials;
  const removeVisible = !isMobile && !renaming && manageableOwnMachine && !cloudMachine;
  const managementGroupVisible =
    shareControlVisible ||
    restartVisible ||
    (!isMobile && !renaming && !isCloudPendingOrError && !!onPing);
  const destructiveGroupVisible = revokeVisible || removeVisible;
  const updateVisible =
    !isCloudPendingOrError && effectiveRpcOnline && !!daemonUpdate && !!onUpgradeDaemon;
  const actionsMenuVisible =
    !renaming &&
    isMobile &&
    !readOnly &&
    !isCloudPendingOrError &&
    (isOwn || canDelete || !!onRestartDaemon || !!onPing || (updateVisible && !!daemonUpdate));
  const externalAccordionHeader = accordion?.headerRenderedExternally === true;
  const detailToolbarVisible =
    !externalAccordionHeader ||
    manageableOwnMachine ||
    !!onPing ||
    shareControlVisible ||
    restartVisible ||
    destructiveGroupVisible ||
    updateVisible;

  const metaBadges = (
    <>
      {isLocal && <Badge>{t('workspace.machines.thisDevice', 'This machine')}</Badge>}
      {ownerName && !isOwn && (
        <Badge icon={<UserRound {...stylex.props(styles.iconFill)} />}>{ownerName}</Badge>
      )}
      {cloudDisplay ? (
        <>
          {isMobile && (
            <CloudMachineStatusIndicator
              displayState={cloudDisplay.displayState}
              label={formatCloudMachineDisplayStateLabel(cloudDisplay.displayState, t)}
              size="sm"
            />
          )}
          <CloudMachineSpecBadge shape={cloudDisplay.shape} />
          {isMobile && (
            <Badge>{formatCloudMachineDisplayStateLabel(cloudDisplay.displayState, t)}</Badge>
          )}
          {cloudDisplay.region ? <Badge>{cloudDisplay.region}</Badge> : null}
        </>
      ) : (
        <>
          {isMobile && (
            <span
              aria-hidden
              {...stylex.props(
                styles.statusDot,
                styles.statusDotSmall,
                isOnline && styles.statusDotOnline
              )}
            />
          )}
          <Badge icon={<Laptop {...stylex.props(styles.iconFill)} />}>{machine.os || '-'}</Badge>
          <Badge>
            <span {...stylex.props(styles.mono)}>
              {machine.cliVersion ? `v${machine.cliVersion}` : t('machines.never', 'Never')}
            </span>
          </Badge>
        </>
      )}
    </>
  );

  const nestedHeroActions = manageableOwnMachine ? (
    <>
      {onPing ? (
        <Button
          type="button"
          variant="secondary"
          size="small"
          disabled={!effectiveRpcOnline || pinging}
          xstyle={
            effectiveRpcOnline && effectivePingLatencyMs !== null ? styles.nestedPingOk : undefined
          }
          onClick={() => void handlePing()}
        >
          {pinging ? (
            <Spinner size="small" label={null} />
          ) : (
            <Activity {...stylex.props(styles.icon14)} />
          )}
          {effectiveRpcOnline && effectivePingLatencyMs !== null
            ? `${t('settings.agent.machinePing.latency', '{{latency}} ms', {
                latency: String(effectivePingLatencyMs),
              })} · ${t('settings.agent.machinePing.button', 'Ping')}`
            : t('settings.agent.machinePing.button', 'Ping')}
        </Button>
      ) : null}
      {onRestartDaemon ? (
        <Button
          type="button"
          variant="secondary"
          size="small"
          disabled={!effectiveRpcOnline || restartingDaemon || upgradingDaemon}
          onClick={() => void handleRestartDaemon()}
        >
          {restartingDaemon ? (
            <Spinner size="small" label={null} />
          ) : (
            <RotateCcw {...stylex.props(styles.icon14)} />
          )}
          {t('settings.machines.restartShort', 'Restart')}
        </Button>
      ) : null}
    </>
  ) : null;

  const renderOwnedBy = () => {
    if (!ownerName) return null;
    const label = t('workspace.machines.ownedBy', {
      owner: ownerName,
      defaultValue: 'Owned by {{owner}}',
    });
    const ownerIndex = label.indexOf(ownerName);
    if (!peopleSettingsVisible || ownerIndex < 0) return label;
    return (
      <>
        {label.slice(0, ownerIndex)}
        <Button
          type="button"
          variant="link"
          fontSize="inherit"
          onClick={() => openSettings('people')}
        >
          {ownerName}
        </Button>
        {label.slice(ownerIndex + ownerName.length)}
      </>
    );
  };

  const nestedMetaContent = cloudDisplay ? (
    <>
      <span>
        {cloudDisplay.displayState === 'provisioning'
          ? formatCloudMachineProvisionStage(cloudDisplay.provisionStage, t)
          : formatCloudMachineDisplayStateLabel(cloudDisplay.displayState, t)}
      </span>
      {ownerName && !isOwn ? (
        <>
          <span aria-hidden> · </span>
          <span>{renderOwnedBy()}</span>
        </>
      ) : null}
      {cloudDisplay.region ? (
        <>
          <span aria-hidden> · </span>
          <span>{cloudDisplay.region}</span>
        </>
      ) : null}
      {machine.cliVersion ? (
        <>
          <span aria-hidden> · </span>
          <span {...stylex.props(styles.mono)}>{`v${machine.cliVersion}`}</span>
        </>
      ) : null}
    </>
  ) : (
    <>
      <span>
        {isOnline
          ? t('workspace.machines.online', 'Online')
          : t('workspace.machines.offline', 'Offline')}
      </span>
      {ownerName && !isOwn ? (
        <>
          <span aria-hidden> · </span>
          <span>{renderOwnedBy()}</span>
        </>
      ) : null}
      <span aria-hidden> · </span>
      <span>{machine.os || '-'}</span>
      <span aria-hidden> · </span>
      <span {...stylex.props(styles.mono)}>
        {machine.cliVersion ? `v${machine.cliVersion}` : t('machines.never', 'Never')}
      </span>
    </>
  );

  const nestedLeadingDot = cloudDisplay ? (
    <CloudMachineStatusIndicator
      displayState={cloudDisplay.displayState}
      label={formatCloudMachineDisplayStateLabel(cloudDisplay.displayState, t)}
      size="md"
    />
  ) : (
    <span
      role="img"
      aria-label={
        isOnline
          ? t('workspace.machines.online', 'Online')
          : t('workspace.machines.offline', 'Offline')
      }
      {...stylex.props(styles.statusDot, isOnline && styles.statusDotOnline)}
    />
  );

  const readOnlyBadgeVisible = showReadOnlyBadge ?? !isOwn;
  const nestedTrailingBadges = (
    <>
      {manageableOwnMachine && !renaming ? (
        <Button
          type="button"
          variant="ghost"
          size="mini"
          icon
          aria-label={t('workspace.machines.editName', 'Edit machine name')}
          onClick={() => setRenaming(true)}
        >
          <Pencil {...stylex.props(styles.iconFill)} />
        </Button>
      ) : null}
      {renameSaving ? <Spinner size="small" /> : null}
      {cloudDisplay ? <CloudMachineSpecBadge shape={cloudDisplay.shape} /> : null}
      {isLocal ? <Badge>{t('workspace.machines.thisDevice', 'This machine')}</Badge> : null}
      {readOnlyBadgeVisible ? <Badge>{t('settings.machines.readOnly', 'Read-only')}</Badge> : null}
    </>
  );

  const nestedRenameEditor = renaming ? (
    <Input
      ref={inputRef}
      value={renameDraft}
      disabled={renameSaving}
      size="small"
      className={stylex.props(styles.renameInput).className}
      onChange={(event) => setRenameDraft(event.target.value.replace(/[\r\n]+/g, ' '))}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          setRenameDraft(machine.name);
          setRenaming(false);
          return;
        }
        if (event.key === 'Enter') {
          event.preventDefault();
          event.currentTarget.blur();
        }
      }}
      onBlur={() => void commitRename()}
    />
  ) : null;

  return (
    <div {...stylex.props(styles.pane, accordion && styles.paneInAccordion)}>
      {isNestedDesktopView ? (
        <div {...stylex.props(styles.nestedPane)}>
          {inSettingsPane && onBack ? (
            <>
              <SettingsPageBreadcrumb
                label={renaming ? '' : machine.name || machine.id}
                onBack={onBack}
                leading={
                  <>
                    {nestedLeadingDot}
                    {nestedRenameEditor}
                  </>
                }
                trailing={nestedTrailingBadges}
              />
              {nestedHeroActions ? (
                <SettingsPageActions>{nestedHeroActions}</SettingsPageActions>
              ) : null}
              <SettingsPageLead>{nestedMetaContent}</SettingsPageLead>
            </>
          ) : (
            <>
              <div {...stylex.props(styles.nestedBackRow)}>
                <Button
                  type="button"
                  variant="ghost"
                  size="small"
                  xstyle={styles.nestedBackBtn}
                  onClick={onBack}
                >
                  <ArrowLeft {...stylex.props(styles.icon14)} />
                  {t('settings.tabs.machines', 'Machines')}
                </Button>
              </div>
              <header {...stylex.props(styles.nestedHero)}>
                <div {...stylex.props(styles.nestedHeroMain)}>
                  <div {...stylex.props(styles.nestedTitleRow)}>
                    {nestedLeadingDot}
                    {nestedRenameEditor ?? (
                      <h2 {...stylex.props(styles.nestedTitle)}>{machine.name || machine.id}</h2>
                    )}
                    {nestedTrailingBadges}
                  </div>
                  <p {...stylex.props(styles.nestedMeta)}>{nestedMetaContent}</p>
                </div>
                {nestedHeroActions ? (
                  <div {...stylex.props(styles.nestedHeroActions)}>{nestedHeroActions}</div>
                ) : null}
              </header>
            </>
          )}

          <div {...stylex.props(styles.nestedTabBody)}>
            {daemonUpdateStatus ? (
              <div
                role="status"
                {...stylex.props(surface.formBlock, styles.update, styles.updateNested)}
              >
                {t(`settings.agent.machineLifecycle.phase.${daemonUpdateStatus.phase}`, {
                  defaultValue: {
                    preparing: 'Downloading and checking update',
                    prepared: 'Update prepared',
                    waiting: 'Waiting for running tasks to finish',
                    switching: 'Switching daemon version',
                    observing: 'Checking the new daemon',
                    applied: 'Daemon updated to v{{version}}',
                    'rollback-stop': 'Restoring the previous daemon',
                    'rolled-back': 'Update failed; restored v{{previous}}',
                    blocked: 'Update needs local recovery',
                    failed: 'Update canceled or preparation failed; previous daemon retained',
                    unconfirmed: 'Update outcome is not yet confirmed',
                  }[daemonUpdateStatus.phase],
                  version: daemonUpdateStatus.targetVersion,
                  previous: daemonUpdateStatus.previousVersion,
                })}
              </div>
            ) : null}
            {updateVisible && daemonUpdate ? (
              <div {...stylex.props(surface.formBlock, styles.update, styles.updateNested)}>
                <div {...stylex.props(styles.updateText)}>
                  <div {...stylex.props(styles.updateTitle)}>
                    {t('settings.agent.machineLifecycle.updateAvailable', 'Update available')}
                  </div>
                  <div {...stylex.props(styles.updateVersion)}>
                    {t(
                      'settings.agent.machineLifecycle.updateVersion',
                      'v{{current}} → v{{latest}}',
                      {
                        current: daemonUpdate.currentVersion,
                        latest: daemonUpdate.latestVersion,
                      }
                    )}
                  </div>
                </div>
                <div {...stylex.props(styles.updateActions)}>
                  <Tooltip.Root>
                    <Tooltip.Trigger
                      render={
                        <Button
                          size="small"
                          variant="secondary"
                          disabled={restartingDaemon || upgradingDaemon}
                          onClick={() => void handleUpgradeDaemon('immediate')}
                        >
                          {t(
                            'settings.agent.machineLifecycle.upgradeImmediatelyButton',
                            'Update now'
                          )}
                        </Button>
                      }
                    />
                    <Tooltip.Content>
                      {t(
                        'settings.agent.machineLifecycle.upgradeImmediatelyHint',
                        'Interrupts running conversations'
                      )}
                    </Tooltip.Content>
                  </Tooltip.Root>
                  <Button
                    size="small"
                    disabled={restartingDaemon || upgradingDaemon}
                    onClick={() => void handleUpgradeDaemon()}
                  >
                    {upgradingDaemon ? (
                      <Spinner size="small" />
                    ) : (
                      <Download {...stylex.props(styles.icon14)} />
                    )}
                    {t(
                      'settings.agent.machineLifecycle.upgradeAfterIdleButton',
                      'Update when idle'
                    )}
                  </Button>
                </div>
              </div>
            ) : null}

            {cloudMachine ? (
              <CloudMachineComputeSection
                cloudMachine={cloudMachine}
                controlsEnabled={cloudMachineControlsEnabled}
                allowedShapes={cloudAllowedShapes}
                isRealOnline={isRealOnline ?? false}
                isWaking={isCloudWaking}
                activeSessionCount={activeCloudSessionCount}
                flush
                onWake={onWakeCloudMachine}
                onSleep={onSleepCloudMachine}
                onUpdateSpec={onUpdateCloudMachineSpec}
                onRetryProvision={onRetryCloudMachineProvision}
                onRemove={onRemoveCloudMachine}
              />
            ) : null}

            {!isCloudPendingOrError ? (
              <DeviceResourceMonitor
                flush
                snapshot={monitorSnapshot}
                state={monitorState}
                os={machine.os}
                cliVersion={machine.cliVersion}
                sessionMetas={monitorSessionMetas}
                agentConfigs={configs}
                onOpenSession={onOpenMonitorSession}
                onTerminateSession={onTerminateMonitorSession}
                offlineActions={offlineSettingsActions}
              />
            ) : null}

            {!isCloudPendingOrError ? (accessContent ?? footer) : null}

            {manageableOwnMachine &&
            ((ordinarySharing && onSharedWithTeamChange) || props.onRestoreIdentity) ? (
              <CompactSection boxed>
                {ordinarySharing && onSharedWithTeamChange ? (
                  <CompactRow
                    label={t('workspace.machines.shareMachineLabel', 'Share machine')}
                    helper={t(
                      'settings.machines.shareMachineHelper',
                      'Allow teammates to see shared folders and run sessions on this machine.'
                    )}
                  >
                    {sharing ? (
                      <Spinner size="small" />
                    ) : (
                      <Switch
                        checked={effectiveShared}
                        onCheckedChange={(checked) => void handleSharedToggle(checked)}
                        aria-label={t('workspace.machines.shareToggle', {
                          machineName: machine.name,
                          defaultValue: 'Share {{machineName}} with the team',
                        })}
                      />
                    )}
                  </CompactRow>
                ) : null}
                {props.onRestoreIdentity ? (
                  <MachineIdentityRestore
                    key={machine.id}
                    inline
                    machine={machine}
                    candidates={props.restoreIdentityCandidates ?? []}
                    encryptedWorkspace={!ordinarySharing}
                    onRestore={props.onRestoreIdentity}
                  />
                ) : null}
              </CompactSection>
            ) : null}

            {manageableOwnMachine &&
            (!cloudMachine || (canRevokeCredentials && onRevokeCredentials)) ? (
              <CompactSection
                title={t('settings.machines.dangerZone', 'Danger zone')}
                tone="danger"
                boxed
              >
                {canRevokeCredentials && onRevokeCredentials ? (
                  <CompactRow
                    label={t('settings.devices.credentials.disconnect', 'Revoke machine access')}
                    helper={t(
                      'settings.machines.revokeHelper',
                      'Signs this machine out of every workspace. Reconnecting requires a new pairing.'
                    )}
                  >
                    <Button
                      type="button"
                      variant="secondary"
                      size="small"
                      tone="destructive"
                      aria-label={t(
                        'settings.devices.credentials.disconnect',
                        'Revoke machine access'
                      )}
                      disabled={revoking}
                      onClick={() => setRevokeOpen(true)}
                    >
                      {revoking ? <Spinner size="small" /> : null}
                      {t('settings.devices.credentials.disconnect', 'Revoke machine access')}
                    </Button>
                  </CompactRow>
                ) : null}
                {!cloudMachine ? (
                  <CompactRow
                    label={t('workspace.machines.removeFromWorkspace', 'Remove from workspace')}
                    helper={
                      canDelete
                        ? t(
                            'settings.machines.removeOfflineHelper',
                            'Remove this offline machine from the workspace.'
                          )
                        : t(
                            'workspace.machines.removeUnavailableOnline',
                            'Stop Lody on this machine before removing it from this workspace.'
                          )
                    }
                  >
                    <Button
                      type="button"
                      variant="secondary"
                      size="small"
                      tone="destructive"
                      aria-label={t(
                        'workspace.machines.removeFromWorkspace',
                        'Remove from workspace'
                      )}
                      disabled={!canDelete || deleting}
                      onClick={() => setDeleteOpen(true)}
                    >
                      {deleting ? <Spinner size="small" /> : null}
                      {t('workspace.machines.removeAction', 'Remove')}
                    </Button>
                  </CompactRow>
                ) : null}
              </CompactSection>
            ) : null}
          </div>
        </div>
      ) : (
        <>
          {detailToolbarVisible ? (
            <header
              {...stylex.props(
                styles.header,
                externalAccordionHeader && styles.headerCompact,
                accordion && !externalAccordionHeader && styles.headerSticky
              )}
            >
              <MobileSettingsDetailHeader active={isMobile}>
                <div {...stylex.props(styles.toolbar)}>
                  {accordion && !externalAccordionHeader ? (
                    cloudDisplay ? (
                      <CloudMachineStatusIndicator
                        displayState={cloudDisplay.displayState}
                        label={formatCloudMachineDisplayStateLabel(cloudDisplay.displayState, t)}
                        size="md"
                      />
                    ) : (
                      <span
                        role="img"
                        aria-label={
                          isOnline
                            ? t('workspace.machines.online', 'Online')
                            : t('workspace.machines.offline', 'Offline')
                        }
                        {...stylex.props(styles.statusDot, isOnline && styles.statusDotOnline)}
                      />
                    )
                  ) : null}
                  <div {...stylex.props(isMobile ? styles.titleGroupMobile : styles.titleGroup)}>
                    {renaming ? (
                      <Input
                        ref={inputRef}
                        value={renameDraft}
                        disabled={renameSaving}
                        size="small"
                        className={stylex.props(styles.renameInput).className}
                        onChange={(event) =>
                          setRenameDraft(event.target.value.replace(/[\r\n]+/g, ' '))
                        }
                        onKeyDown={(event) => {
                          if (event.key === 'Escape') {
                            event.preventDefault();
                            setRenameDraft(machine.name);
                            setRenaming(false);
                            return;
                          }
                          if (event.key === 'Enter') {
                            event.preventDefault();
                            event.currentTarget.blur();
                          }
                        }}
                        onBlur={() => void commitRename()}
                      />
                    ) : externalAccordionHeader ? (
                      manageableOwnMachine ? (
                        <Button variant="ghost" size="small" onClick={() => setRenaming(true)}>
                          <Pencil {...stylex.props(styles.icon12)} />
                          {t('workspace.machines.editName', 'Edit machine name')}
                        </Button>
                      ) : null
                    ) : (
                      <>
                        <h2 {...stylex.props(styles.title, isMobile && styles.titleMobile)}>
                          {machine.name || machine.id}
                        </h2>
                        {renameSaving && <Spinner size="small" />}
                        {!isMobile && manageableOwnMachine && (
                          <Button
                            variant="ghost"
                            size="mini"
                            icon
                            aria-label={t('workspace.machines.editName', 'Edit machine name')}
                            onClick={() => setRenaming(true)}
                          >
                            <Pencil {...stylex.props(styles.iconFill)} />
                          </Button>
                        )}
                      </>
                    )}
                  </div>
                  {onPing && !renaming && !isMobile && !isCloudPendingOrError && (
                    <div {...stylex.props(styles.ping, !shareControlVisible && styles.pushEnd)}>
                      <Button
                        variant="ghost"
                        size="small"
                        disabled={pinging}
                        onClick={() => void handlePing()}
                      >
                        {pinging ? (
                          <Spinner size="small" />
                        ) : (
                          <Activity {...stylex.props(styles.icon14)} />
                        )}
                        {t('settings.agent.machinePing.button', 'Ping')}
                      </Button>
                      {pingLatencyMs !== null && (
                        <span {...stylex.props(styles.latency)}>
                          {t('settings.agent.machinePing.latency', '{{latency}} ms', {
                            latency: String(pingLatencyMs),
                          })}
                        </span>
                      )}
                    </div>
                  )}
                  {shareControlVisible && (
                    <div {...stylex.props(styles.share)}>
                      <span {...stylex.props(styles.shareLabel)}>
                        {t('workspace.machines.shareMachineLabel', 'Share machine')}
                      </span>
                      {sharing ? (
                        <Spinner size="small" />
                      ) : (
                        <Switch
                          checked={effectiveShared}
                          onCheckedChange={(checked) => void handleSharedToggle(checked)}
                          aria-label={t('workspace.machines.shareToggle', {
                            machineName: machine.name,
                            defaultValue: 'Share {{machineName}} with the team',
                          })}
                        />
                      )}
                    </div>
                  )}
                  {restartVisible && (
                    <Tooltip.Root>
                      <Tooltip.Trigger
                        render={
                          <Button
                            variant="ghost"
                            size="small"
                            icon
                            aria-label={t(
                              'settings.agent.machineLifecycle.restartButton',
                              'Restart daemon'
                            )}
                            disabled={restartingDaemon || upgradingDaemon}
                            onClick={() => void handleRestartDaemon()}
                          >
                            {restartingDaemon ? (
                              <Spinner size="small" />
                            ) : (
                              <RotateCcw {...stylex.props(styles.iconFill)} />
                            )}
                          </Button>
                        }
                      />
                      <Tooltip.Content>
                        {t('settings.agent.machineLifecycle.restartButton', 'Restart daemon')}
                      </Tooltip.Content>
                    </Tooltip.Root>
                  )}
                  {managementGroupVisible && destructiveGroupVisible && (
                    <div aria-hidden {...stylex.props(styles.groupRule)} />
                  )}
                  {revokeVisible && (
                    <Tooltip.Root>
                      <Tooltip.Trigger
                        render={
                          <Button
                            variant="ghost"
                            size="small"
                            icon
                            tone="destructive"
                            aria-label={t(
                              'settings.devices.credentials.disconnect',
                              'Revoke machine access'
                            )}
                            disabled={revoking}
                            onClick={() => setRevokeOpen(true)}
                          >
                            {revoking ? (
                              <Spinner size="small" />
                            ) : (
                              <Unplug {...stylex.props(styles.iconFill)} />
                            )}
                          </Button>
                        }
                      />
                      <Tooltip.Content>
                        {t('settings.devices.credentials.disconnect', 'Revoke machine access')}
                      </Tooltip.Content>
                    </Tooltip.Root>
                  )}
                  {removeVisible ? (
                    <Tooltip.Root>
                      <Tooltip.Trigger
                        render={
                          <span {...stylex.props(styles.tooltipAnchor)}>
                            <Button
                              variant="ghost"
                              size="small"
                              tone="destructive"
                              aria-label={t(
                                'workspace.machines.removeFromWorkspace',
                                'Remove from workspace'
                              )}
                              disabled={!canDelete || deleting}
                              onClick={() => setDeleteOpen(true)}
                            >
                              {deleting ? (
                                <Spinner size="small" />
                              ) : (
                                <LogOut {...stylex.props(styles.icon14)} />
                              )}
                              {t('workspace.machines.removeFromWorkspace', 'Remove from workspace')}
                            </Button>
                          </span>
                        }
                      />
                      {!canDelete ? (
                        <Tooltip.Content>
                          {t(
                            'workspace.machines.removeUnavailableOnline',
                            'Stop Lody on this machine before removing it from this workspace.'
                          )}
                        </Tooltip.Content>
                      ) : null}
                    </Tooltip.Root>
                  ) : null}
                  {actionsMenuVisible && (
                    <Menu.Root>
                      <Menu.Trigger
                        render={
                          <Button
                            variant="ghost"
                            size="small"
                            icon
                            aria-label={t('workspace.machines.moreActions', 'Machine options')}
                          >
                            {sharing ? (
                              <Spinner size="small" />
                            ) : (
                              <MoreHorizontal {...stylex.props(styles.iconFill)} />
                            )}
                          </Button>
                        }
                      />
                      <Menu.Content
                        align="end"
                        finalFocus={() => {
                          if (!pendingRenameRef.current) return undefined;
                          pendingRenameRef.current = false;
                          requestAnimationFrame(() => {
                            inputRef.current?.focus();
                            inputRef.current?.select();
                          });
                          return false;
                        }}
                      >
                        {isMobile && manageableOwnMachine && (
                          <Menu.Item
                            icon={Pencil}
                            onClick={() => {
                              pendingRenameRef.current = true;
                              setRenaming(true);
                            }}
                          >
                            {t('workspace.machines.editName', 'Edit machine name')}
                          </Menu.Item>
                        )}
                        {isMobile &&
                          manageableOwnMachine &&
                          ordinarySharing &&
                          onSharedWithTeamChange && (
                            <Menu.Item
                              closeOnClick={false}
                              onClick={() => {
                                if (sharing) return;
                                void handleSharedToggle(!effectiveShared);
                              }}
                              disabled={sharing}
                              icon={Users}
                              endContent={
                                <Switch
                                  checked={effectiveShared}
                                  disabled={sharing}
                                  aria-hidden
                                  tabIndex={-1}
                                  className={stylex.props(styles.switchInMenu).className}
                                />
                              }
                            >
                              {t('workspace.machines.shareMachineLabel', 'Share machine')}
                            </Menu.Item>
                          )}
                        {isMobile &&
                          isOwn &&
                          (onPing || (updateVisible && daemonUpdate) || onRestartDaemon) && (
                            <Menu.Separator />
                          )}
                        {isMobile && onPing && (
                          <Menu.Item
                            closeOnClick={false}
                            onClick={() => {
                              void handlePing();
                            }}
                            disabled={pinging}
                            icon={pinging ? <Spinner size="small" /> : Activity}
                            shortcut={
                              pingLatencyMs !== null ? (
                                <span {...stylex.props(styles.mono)}>
                                  {t('settings.agent.machinePing.latency', '{{latency}} ms', {
                                    latency: String(pingLatencyMs),
                                  })}
                                </span>
                              ) : undefined
                            }
                          >
                            {t('settings.agent.machinePing.button', 'Ping')}
                          </Menu.Item>
                        )}
                        {isMobile && updateVisible && daemonUpdate && (
                          <Menu.Item
                            onClick={() => void handleUpgradeDaemon()}
                            disabled={restartingDaemon || upgradingDaemon}
                            icon={upgradingDaemon ? <Spinner size="small" /> : Download}
                          >
                            {t(
                              'settings.agent.machineLifecycle.upgradeAndRestartButton',
                              'Update and restart'
                            )}
                          </Menu.Item>
                        )}
                        {onRestartDaemon && (
                          <Menu.Item
                            onClick={() => void handleRestartDaemon()}
                            disabled={restartingDaemon || upgradingDaemon}
                            icon={restartingDaemon ? <Spinner size="small" /> : RotateCcw}
                          >
                            {t('settings.agent.machineLifecycle.restartButton', 'Restart daemon')}
                          </Menu.Item>
                        )}
                        {isMobile && isOwn && !cloudMachine && (
                          <>
                            <Menu.Separator />
                            <Menu.Item
                              closeOnClick={false}
                              onClick={() => {
                                setDeleteOpen(true);
                              }}
                              disabled={!canDelete || deleting}
                              tone="destructive"
                              icon={LogOut}
                            >
                              {canDelete
                                ? t(
                                    'workspace.machines.removeFromWorkspace',
                                    'Remove from workspace'
                                  )
                                : t(
                                    'workspace.machines.removeUnavailableOnlineShort',
                                    'Stop machine before removing'
                                  )}
                            </Menu.Item>
                          </>
                        )}
                      </Menu.Content>
                    </Menu.Root>
                  )}
                  {accordion && !externalAccordionHeader ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="small"
                      icon
                      aria-label={t('settings.machines.collapseMachine', {
                        machine: machine.name || machine.id,
                        defaultValue: 'Collapse {{machine}}',
                      })}
                      aria-expanded={true}
                      onClick={accordion.onCollapse}
                    >
                      <ChevronUp {...stylex.props(styles.iconFill)} aria-hidden />
                    </Button>
                  ) : null}
                  {accordion && !externalAccordionHeader ? (
                    <WorkspaceMachineOwnerAvatar owner={accordion.meta.owner} />
                  ) : null}
                </div>
              </MobileSettingsDetailHeader>
              {/* Desktop (story) keeps the meta badges in the header; on mobile they
            move to the first line of the content, flush with the body. */}
              {!isMobile && accordion ? (
                externalAccordionHeader ? null : (
                  <div {...stylex.props(styles.summaryRow)}>
                    <WorkspaceMachineAccordionSummary meta={accordion.meta} showOwner={false} />
                  </div>
                )
              ) : !isMobile ? (
                <div {...stylex.props(styles.metaRow)}>{metaBadges}</div>
              ) : null}
              {hasDuplicate && (
                <div role="status" {...stylex.props(surface.formBlock, styles.update)}>
                  {t(
                    'settings.machines.duplicateId',
                    'Two computers are running Lody as this machine and may run the same tasks. Quit Lody on one of them.'
                  )}
                </div>
              )}
              {daemonUpdateStatus && (
                <div role="status" {...stylex.props(surface.formBlock, styles.update)}>
                  {t(`settings.agent.machineLifecycle.phase.${daemonUpdateStatus.phase}`, {
                    defaultValue: {
                      preparing: 'Downloading and checking update',
                      prepared: 'Update prepared',
                      waiting: 'Waiting for running tasks to finish',
                      switching: 'Switching daemon version',
                      observing: 'Checking the new daemon',
                      applied: 'Daemon updated to v{{version}}',
                      'rollback-stop': 'Restoring the previous daemon',
                      'rolled-back': 'Update failed; restored v{{previous}}',
                      blocked: 'Update needs local recovery',
                      failed: 'Update canceled or preparation failed; previous daemon retained',
                      unconfirmed: 'Update outcome is not yet confirmed',
                    }[daemonUpdateStatus.phase],
                    version: daemonUpdateStatus.targetVersion,
                    previous: daemonUpdateStatus.previousVersion,
                  })}
                </div>
              )}
              {updateVisible && daemonUpdate && (
                <div {...stylex.props(surface.formBlock, styles.update)}>
                  <div {...stylex.props(styles.updateText)}>
                    <div {...stylex.props(styles.updateTitle)}>
                      {t('settings.agent.machineLifecycle.updateAvailable', 'Update available')}
                    </div>
                    <div {...stylex.props(styles.updateVersion)}>
                      {t(
                        'settings.agent.machineLifecycle.updateVersion',
                        'v{{current}} → v{{latest}}',
                        {
                          current: daemonUpdate.currentVersion,
                          latest: daemonUpdate.latestVersion,
                        }
                      )}
                    </div>
                  </div>
                  <div {...stylex.props(styles.updateActions)}>
                    <Tooltip.Root>
                      <Tooltip.Trigger
                        render={
                          <Button
                            size="small"
                            variant="secondary"
                            disabled={restartingDaemon || upgradingDaemon}
                            onClick={() => void handleUpgradeDaemon('immediate')}
                          >
                            {t(
                              'settings.agent.machineLifecycle.upgradeImmediatelyButton',
                              'Update now'
                            )}
                          </Button>
                        }
                      />
                      <Tooltip.Content>
                        {t(
                          'settings.agent.machineLifecycle.upgradeImmediatelyHint',
                          'Interrupts running conversations'
                        )}
                      </Tooltip.Content>
                    </Tooltip.Root>
                    <Button
                      size="small"
                      disabled={restartingDaemon || upgradingDaemon}
                      onClick={() => void handleUpgradeDaemon()}
                    >
                      {upgradingDaemon ? (
                        <Spinner size="small" />
                      ) : (
                        <Download {...stylex.props(styles.icon14)} />
                      )}
                      {t(
                        'settings.agent.machineLifecycle.upgradeAfterIdleButton',
                        'Update when idle'
                      )}
                    </Button>
                  </div>
                </div>
              )}
            </header>
          ) : null}

          <div {...stylex.props(styles.body, accordion && styles.bodyInAccordion)}>
            {isMobile && (
              <div {...stylex.props(styles.metaRow, styles.metaRowMobile)}>{metaBadges}</div>
            )}
            {mode === 'devices' ? (
              <>
                {cloudMachine ? (
                  <CloudMachineComputeSection
                    cloudMachine={cloudMachine}
                    controlsEnabled={cloudMachineControlsEnabled}
                    allowedShapes={cloudAllowedShapes}
                    isRealOnline={isRealOnline ?? false}
                    isWaking={isCloudWaking}
                    activeSessionCount={activeCloudSessionCount}
                    onWake={onWakeCloudMachine}
                    onSleep={onSleepCloudMachine}
                    onUpdateSpec={onUpdateCloudMachineSpec}
                    onRetryProvision={onRetryCloudMachineProvision}
                    onRemove={onRemoveCloudMachine}
                  />
                ) : null}
                {!isCloudPendingOrError ? footer : null}
                {!isCloudPendingOrError ? (
                  <DeviceResourceMonitor
                    snapshot={monitorSnapshot}
                    state={monitorState}
                    sessionMetas={monitorSessionMetas}
                    agentConfigs={configs}
                    onOpenSession={onOpenMonitorSession}
                    onTerminateSession={onTerminateMonitorSession}
                    offlineActions={offlineSettingsActions}
                  />
                ) : null}
              </>
            ) : (
              <MachineProvidersSection
                machine={machine}
                configs={configs}
                setups={setups}
                onAddConfig={onAddConfig}
                onEditConfig={onEditConfig}
                onDeleteConfig={onDeleteConfig}
                onRefreshConfig={onRefreshConfig}
                onRetrySetup={onRetrySetup}
                onDeleteSetup={onDeleteSetup}
              />
            )}
          </div>

          {mode === 'devices' && isOwn && !readOnly && props.onRestoreIdentity ? (
            <MachineIdentityRestore
              key={machine.id}
              machine={machine}
              candidates={props.restoreIdentityCandidates ?? []}
              encryptedWorkspace={!ordinarySharing}
              onRestore={props.onRestoreIdentity}
            />
          ) : null}
        </>
      )}
      {!isCloudPendingOrError ? <MachinePluginSettings machineId={machine.id} /> : null}

      <AlertDialog.Root open={deleteOpen} onOpenChange={setDeleteOpen}>
        <AlertDialog.Content>
          <AlertDialog.Header>
            <AlertDialog.Title>
              {t('workspace.machines.removeConfirmTitle', 'Remove machine from workspace?')}
            </AlertDialog.Title>
            <AlertDialog.Description>
              {t('workspace.machines.removeConfirmDescription', {
                machineName: machine.name,
                defaultValue:
                  'Remove {{machineName}} from this workspace. It can appear again if it reconnects to this workspace later.',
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
              {t('workspace.machines.removeAction', 'Remove')}
            </Button>
          </AlertDialog.Footer>
        </AlertDialog.Content>
      </AlertDialog.Root>

      <AlertDialog.Root open={revokeOpen} onOpenChange={setRevokeOpen}>
        <AlertDialog.Content>
          <AlertDialog.Header>
            <AlertDialog.Title>
              {t('settings.devices.credentials.confirmTitle', 'Revoke machine access?')}
            </AlertDialog.Title>
            <AlertDialog.Description>
              {t(
                'settings.devices.credentials.confirmDescription',
                '{{machine}} will be signed out of every workspace. To reconnect it, create a new machine connection request.',
                { machine: machine.name }
              )}
            </AlertDialog.Description>
          </AlertDialog.Header>
          <AlertDialog.Footer>
            <AlertDialog.Cancel>{t('common.cancel', 'Cancel')}</AlertDialog.Cancel>
            <Button
              onClick={() => {
                setRevokeOpen(false);
                setRevoking(true);
                // A failure is reported by the callback itself.
                void onRevokeCredentials?.()
                  .catch(() => undefined)
                  .finally(() => setRevoking(false));
              }}
              variant="destructive"
            >
              {t('settings.devices.credentials.disconnect', 'Revoke machine access')}
            </Button>
          </AlertDialog.Footer>
        </AlertDialog.Content>
      </AlertDialog.Root>
    </div>
  );
}

/** The empty list, standing in for the card's rows. */
function EmptyProviders({ onAdd }: { onAdd: () => void }) {
  const { t } = useTranslation();
  return (
    <div {...stylex.props(styles.empty)}>
      <Bot {...stylex.props(styles.emptyIcon)} />
      <p {...stylex.props(styles.emptyCopy)}>
        {t('settings.agent.provider.empty', 'No providers on this machine yet.')}
      </p>
      <Button variant="secondary" size="small" onClick={onAdd}>
        <Plus {...stylex.props(styles.icon14)} />
        {t('settings.agent.provider.addProvider', 'Add provider')}
      </Button>
    </div>
  );
}

type ProviderUsage = { conversations: number; lastUsedAt: number | null };
const EMPTY_USAGE: ProviderUsage = { conversations: 0, lastUsedAt: null };

/**
 * How much each provider on a machine is used, from the session index already
 * in memory: its open conversations, and when any of them last moved. No
 * request is made; an empty index reads as unused.
 */
function useProviderUsage(machineId: string, enabled: boolean): Map<string, ProviderUsage> {
  const sessions = useAtomValue(sessionMetaCacheAtom);
  return useMemo(() => {
    const usage = new Map<string, ProviderUsage>();
    if (!enabled) return usage;
    for (const session of Object.values(sessions)) {
      if (session.machineId !== machineId || !session.agentConfigId) continue;
      const entry = usage.get(session.agentConfigId) ?? { conversations: 0, lastUsedAt: null };
      if (!session.isArchived) entry.conversations += 1;
      const at = session.lastMessageAt ?? Date.parse(session.createdAt);
      if (Number.isFinite(at) && (entry.lastUsedAt == null || at > entry.lastUsedAt)) {
        entry.lastUsedAt = at;
      }
      usage.set(session.agentConfigId, entry);
    }
    return usage;
  }, [enabled, machineId, sessions]);
}

/**
 * What an empty machine could run, one click from the dialog opened on each:
 * the empty state's own content rather than a sentence pointing at a button.
 */
function AvailableProviders({
  machineName,
  configs,
  onAdd,
}: {
  machineName: string;
  configs: AgentConfigMeta[];
  onAdd: (initialForm: Partial<AgentConfigFormData>) => void;
}) {
  const { t } = useTranslation();
  const available = useMemo(() => listAvailableAddableProviders(t, configs), [configs, t]);
  // An empty machine is shown what it could run: the onboarding wall of marks,
  // each opening the add dialog already on that agent.
  return (
    <section {...stylex.props(styles.wallSection)}>
      <p {...stylex.props(styles.quietLine)}>
        {t('settings.agent.provider.emptyOnMachine', 'No agents on {{machine}} yet', {
          machine: machineName,
        })}
      </p>
      <div {...stylex.props(styles.wall)}>
        {available.map((provider) => (
          <Button
            key={provider.key}
            type="button"
            variant="ghost"
            shape="pill"
            title={provider.description}
            onClick={() => onAdd(provider.initialForm)}
          >
            <span {...stylex.props(styles.wallMark)}>
              <AgentIcon
                cliType={provider.cliType}
                agentType={provider.agentType}
                className={stylex.props(styles.wallGlyph).className}
              />
            </span>
            {provider.label}
          </Button>
        ))}
      </div>
    </section>
  );
}

export function MachineProvidersSection(props: MachineProvidersSectionProps) {
  const reason = useAgentManagementReason(props.machine, props.ownerName);
  if (!reason)
    return (
      <>
        <SupportedMachineProvidersSection {...props} />
        <MachineExecutionApprovals machineId={props.machine.id} />
      </>
    );
  return (
    <>
      <WorkspaceFeatureReasonNotice reason={reason} />
      {props.configs.length > 0 ? (
        <ul {...stylex.props(styles.readOnlyAgents)}>
          {props.configs.map((config) => (
            <li key={config.id} {...stylex.props(styles.readOnlyAgent)}>
              <span {...stylex.props(styles.wallMark)}>
                <AgentIcon
                  cliType={config.cliType}
                  agentType={config.agentType}
                  brandId={config.brandId}
                  className={stylex.props(styles.wallGlyph).className}
                />
              </span>
              {config.name}
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}

function UnsupportedRemoteMachineDetailPane(props: MachineDetailPaneProps) {
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  const inSettingsPane = useInSettingsPane();
  const isNestedDesktopView = !isMobile && props.mode === 'devices' && !!props.onBack;
  const detailContent = props.mode === 'devices' ? (props.accessContent ?? props.footer) : null;
  return (
    <div {...stylex.props(styles.pane, props.accordion && styles.paneInAccordion)}>
      {isNestedDesktopView ? (
        inSettingsPane && props.onBack ? (
          <SettingsPageBreadcrumb
            label={props.machine.name || props.machine.id}
            onBack={props.onBack}
          />
        ) : (
          <div {...stylex.props(styles.nestedBackRow)}>
            <Button
              type="button"
              variant="ghost"
              size="small"
              xstyle={styles.nestedBackBtn}
              onClick={props.onBack}
            >
              <ArrowLeft {...stylex.props(styles.icon14)} />
              {t('settings.tabs.machines', 'Machines')}
            </Button>
          </div>
        )
      ) : null}
      {detailContent}
      <WorkspaceFeatureNotice feature="rpc" />
    </div>
  );
}

export function MachineDetailPane(props: MachineDetailPaneProps) {
  const allowed = useWorkspaceFeature('rpc');
  return allowed || props.isLocal ? (
    <SupportedMachineDetailPane {...props} />
  ) : (
    <UnsupportedRemoteMachineDetailPane {...props} />
  );
}
