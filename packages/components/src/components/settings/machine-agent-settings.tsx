import type { ManagedDaemonUpdateStatus } from '@lody/shared';
import type { ManagedDaemonUpgradeOptions } from '@lody/shared';
import {
  useLegacyWorkspaceMutation,
  useLegacyWorkspaceQuery,
} from '@/hooks/use-legacy-workspace-query';
import { useAgentManagementReason } from '@/hooks/use-agent-management-reason';
import { machineAgentErrorMessage } from '@/lib/machine-agent-control';
import { useAgentEditor } from './use-agent-editor';
import { useWorkspaceSecurityContext } from '@/hooks/use-machine-access';
import { resolveMachineAccess } from '@/lib/machine-access';
import { text as uiText } from '@lody/ui/tokens/scales.stylex';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import { useNavigate } from '@tanstack/react-router';
import { cloudOperations } from '@/lib/cloud-api-operations';
import {
  MACHINE_PROTOCOL_CAPABILITIES,
  machineSupportsProtocolCapability,
  machineSupportsProviderSetupProtocol,
  type AcpSessionMonitorSnapshot,
  type AgentConfigId,
  type AgentConfigMeta,
  type MachineId,
  type MachineViewMeta,
  type ProviderSetupTask,
  type SessionId,
  type WorkspaceId,
} from '@lody/shared';
import { Check, ChevronDown, ChevronRight, Plus, Search, X } from 'lucide-react';
import { Spinner } from '@lody/ui/spinner';
import { Input } from '@lody/ui/input';
import { toast } from '@/lib/toast';
import { activeWorkspaceRuntimeAtom, authTokenAtom, type WorkspaceRuntime } from '@/atoms/runtime';
import {
  lodyAgentFeatureEnabledAtom,
  settingsActionIntentAtom,
  settingsDialogOpenAtom,
} from '@/atoms/settings';
import { sessionMetaCacheAtom } from '@/atoms/doc-meta';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } from '@/atoms/workspace-context';
import { localMachineIdAtom } from '@/atoms/local-probe';
import {
  cmdRetryProviderSetupAtom,
  cmdSubmitAgentConfigAtom,
  deleteAgentConfigAtom,
  deleteProviderSetupAtom,
  getAllAgentConfigAtom,
  getAllProviderSetupsAtom,
} from '@/atoms/agents';
import { machineSettingsFilterAtom } from '@/atoms/settings-machine-tab';
import { useVisibleMachineMetas } from '@/hooks/use-visible-machine-metas';
import { useVisibleLocalProjectsFromMachineIndex } from '@/hooks/use-visible-local-projects';
import { useMachineActions } from '@/hooks/use-machine-actions';
import { useMachineFlockAgentConfigsForMachineIds } from '@/hooks/use-machine-flock-agent-configs';
import { useRefreshMachineAcpCapabilities } from '@/hooks/use-refresh-machine-acp-capabilities';
import { useIntelMacMachines } from '@/hooks/use-intel-mac-machines';
import { useMachineAcpBinaryActions } from '@/hooks/use-machine-acp-binary-actions';
import { useProviderSetupRuntimeProgress } from '@/hooks/use-provider-setup-runtime-progress';
import { useIsMobile } from '@/hooks/use-mobile';
import { canDeleteOfflineMachine, canManageAllMachines } from '@/lib/machine-deletion';
import { useAppCapability } from '@/lib/app-platform';
import {
  fetchLatestDaemonVersion,
  mintMachineLifecycleRequestToken,
  type MachineLifecycleAction,
} from '@/lib/machine-lifecycle-api';
import { useOrganization } from '@/hooks/useOrganization';
import { useStableSession } from '@/hooks/useStableSession';
import { useCloudAction } from '@lody/platform/react';
import type { CloudMachineShape, CloudMachineSummary } from '@lody/cloud-api';
import { presumedOnlineMachineIdsAtom } from '@/atoms/presence';
import { cloudMachinesDeveloperGateAtom } from '@/atoms/settings';
import { useOnlineMachineIds, useRealOnlineMachineIds } from '@/hooks/use-machine-online-status';
import { useEnsureCloudMachineAwake } from '@/hooks/use-ensure-cloud-machine-awake';
import {
  useCloudMachineDeveloperAccess,
  useWorkspaceCloudMachines,
} from '@/hooks/use-workspace-cloud-machines';
import {
  CloudMachineSpecBadge,
  CloudMachineStatusIndicator,
} from '@/components/shared/cloud-machine-status';
import {
  buildCloudMachineDisplayInfo,
  formatCloudMachineDisplayStateLabel,
  formatCloudMachineDisplayStateShortLabel,
  formatCloudMachineProvisionStage,
  isErrorCloudMachineLifecycle,
  isProvisioningCloudMachineLifecycle,
  isReadyCloudMachineLifecycle,
} from '@/lib/cloud-machines';
import { useConvexErrorMessage } from '@/hooks/use-convex-error-message';
import { formatSessionTabSearch } from '@/lib/session-tab-url';
import { useMachineMonitor } from '@/hooks/use-machine-monitor';
import { useMachineLifecycleCapability } from '@/hooks/use-machine-lifecycle-capability';
import { useOpenSettings } from '@/hooks/use-open-settings';
import { AgentIcon } from '@/components/icons/agent-icon';
import { CloudMachineCreateButton } from './cloud-machine-create-dialog';
import {
  useMachinePairingEntry,
  type MachinePairingEntry,
} from '@/components/chat/use-machine-pairing-flow';
import { AddMachineButton, formatMachinePairingUnavailableReason } from './add-machine-button';
import { Button } from '@lody/ui/button';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, duration, ease, focus, radius, space } from '@lody/ui/tokens/scales.stylex';
import { Drawer, DrawerContent, DrawerDescription, DrawerTitle } from '@/ui/drawer';
import { MobileSettingsRow, MobileSettingsSection } from '@/components/mobile/mobile-settings-row';
import { MobileSettingsFoldPanels } from '@/components/mobile/mobile-settings-fold-panels';
import {
  MobileSettingsFoldContext,
  useMobileSettingsFold,
} from '@/components/mobile/mobile-settings-fold-context';
import {
  MachineTabList,
  buildMachineTabItems,
  type MachineTabItem,
  type MachineTabOwner,
} from './machine-tab-list';
import { MachineDetailPane, MachineProvidersSection } from './machine-detail-pane';
import {
  buildWorkspaceMachineSelectionPool,
  getMachineIdentityRestoreCandidates,
  resolveDesktopMachineSelection,
  resolveMachineListFilter,
} from './machine-selection';
import { MachinePills } from './machine-pills';
import {
  MachineBatchUpdateDialog,
  type BatchUpdateMachine,
  type BatchUpdateProbe,
} from './machine-batch-update-dialog';
import {
  batchUpgradeOptions,
  daemonChannelOfVersion,
  newerReleaseForMachine,
  type DaemonChannel,
} from '@/lib/machine-batch-update';
import {
  MachineConnectedResources,
  type MachineConnectedProject,
} from './my-machine-connected-resources';
import {
  AgentConfigDialog,
  buildCreateFormFromLinkTarget,
  type AgentConfigDialogMode,
  type AgentConfigFormData,
  type AgentConfigSubmitPayload,
} from './agent-config-dialog';
import {
  WorkspaceMachineFleetHeader,
  WorkspaceMachineFleetRow,
  type WorkspaceMachineAccordionMeta,
} from './workspace-machine-accordion';
import { CompactSection, SettingsEmptyList, SettingsEmptyState } from './compact-layout';
import { filterMachineFleetItems, type MachineFleetFilterPreset } from './machine-fleet-filter';
import { SettingsPageActions, useInSettingsPane } from './settings-page-header';
import { SettingsLineTabs } from './settings-line-tabs';
import { settingsSurface as surface } from './surface';
import type { ProviderRefreshHandler } from './provider-row';

const TRUNCATE = {
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
} as const;

/** The bottom sheet keeps the home indicator's room below its last row. */
const SHEET_BOTTOM = 'calc(12px + max(0px, var(--safe-area-bottom, 0px)))';

const styles = stylex.create({
  machineSheet: { maxHeight: '80dvh' },
  icon14: { width: '14px', height: '14px', flexShrink: 0 },
  icon16: { width: '16px', height: '16px', flexShrink: 0 },
  hint: { color: colors.tertiaryLabel },
  truncate: TRUNCATE,
  /** A note in the page: the region rung, a fill with no edge. */
  banner: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
  },
  bannerSlot: { paddingInline: space[3], paddingTop: space[3] },
  centered: {
    display: 'flex',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[2],
    height: '100%',
    padding: space[4],
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
  },
  column: { display: 'flex', flexDirection: 'column', width: '100%', minWidth: 0 },
  fill: { height: '100%', minHeight: 0 },
  scroll: { overflowY: 'auto' },
  clip: { flexGrow: 1, minHeight: 0, overflow: 'hidden' },
  mobileBody: { display: 'flex', flexDirection: 'column', paddingBottom: space[4] },
  mobileList: { gap: space[3], padding: space[3] },
  mobileAddMachine: { display: 'flex', justifyContent: 'flex-end' },
  mobileListBody: {
    display: 'flex',
    flexGrow: 1,
    flexDirection: 'column',
    gap: space[3],
    minHeight: 0,
    overflow: 'hidden',
    padding: space[2],
  },
  grow: { flexGrow: 1, minHeight: 0 },
  machineLabel: { display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 },
  machineName: {
    ...TRUNCATE,
    fontSize: uiText.subheadlineSize,
    lineHeight: uiText.subheadlineLeading,
    fontWeight: 400,
  },
  dot: {
    flexShrink: 0,
    width: '8px',
    height: '8px',
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: colors.tertiaryLabel,
  },
  dotOnline: { backgroundColor: colors.success },
  sheetTitle: {
    paddingInline: space[4],
    paddingTop: space[3],
    paddingBottom: space[1],
    textAlign: 'center',
    fontSize: uiText.subheadlineSize,
    lineHeight: uiText.subheadlineLeading,
  },
  srOnly: {
    position: 'absolute',
    width: '1px',
    height: '1px',
    padding: 0,
    margin: '-1px',
    overflow: 'hidden',
    clip: 'rect(0 0 0 0)',
    whiteSpace: 'nowrap',
    borderWidth: 0,
  },
  sheetBody: {
    minHeight: 0,
    overflowY: 'auto',
    paddingInline: space[3],
    paddingTop: space[2],
    paddingBottom: SHEET_BOTTOM,
  },
  /** A row of the machine picker: the whole line is the choice. */
  pickerRow: {
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    gap: space[3],
    width: '100%',
    margin: 0,
    paddingInline: space[4],
    paddingBlock: space[3],
    borderWidth: 0,
    backgroundColor: { default: 'transparent', ':active': colors.hoverFill },
    color: colors.label,
    fontFamily: 'inherit',
    fontSize: uiText.bodySize,
    lineHeight: uiText.bodyLeading,
    textAlign: 'start',
    cursor: 'pointer',
    transitionProperty: 'background-color',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  pickerText: { flexGrow: 1, minWidth: 0 },
  pickerName: {
    ...TRUNCATE,
    display: 'block',
    fontSize: uiText.subheadlineSize,
    lineHeight: uiText.subheadlineLeading,
  },
  pickerMeta: {
    ...TRUNCATE,
    display: 'block',
    marginTop: '2px',
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
  },
  pickerCheck: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
    width: '20px',
    height: '20px',
    color: colors.accent,
  },
  page: { display: 'flex', flexDirection: 'column', gap: space[4], width: '100%', minWidth: 0 },
  heading: { minWidth: 0 },
  machineDot: {
    flexShrink: 0,
    width: '6px',
    height: '6px',
    borderRadius: radius.full,
    backgroundColor: colors.tertiaryLabel,
  },
  machineDotOnline: { backgroundColor: colors.success },
  addGlyph: { width: '14px', height: '14px' },
  headingLine: { display: 'flex', alignItems: 'center', gap: space[1.5] },
  headingSubtitle: {
    margin: 0,
    marginTop: '2px',
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
  },
  stack: { display: 'flex', flexDirection: 'column', gap: space[6] },
  fleetToolbar: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[3],
  },
  fleetSearchWrap: {
    flexGrow: 1,
    flexShrink: 1,
    minWidth: '180px',
    maxWidth: '320px',
  },
  fleetSearchIcon: { width: '14px', height: '14px' },
  fleetFilterTray: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1],
    padding: '3px',
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: colors.trayBackground,
  },
  fleetFilterPill: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
    height: '26px',
    paddingInline: space[3],
    borderWidth: 0,
    borderRadius: radius.small,
    cornerShape: corner.shape,
    backgroundColor: 'transparent',
    color: colors.secondaryLabel,
    fontFamily: 'inherit',
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    fontWeight: 500,
    letterSpacing: uiText.controlTracking,
    cursor: 'pointer',
    whiteSpace: 'nowrap',
    outlineStyle: 'none',
    boxShadow: {
      default: 'none',
      ':focus-visible': `inset 0 0 0 ${focus.ringWidth} ${colors.accent}`,
    },
    transitionProperty: 'background-color, color, box-shadow',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  fleetFilterPillActive: {
    backgroundColor: colors.trayRaised,
    color: colors.label,
    boxShadow: {
      default: shadow.card,
      ':focus-visible': `inset 0 0 0 ${focus.ringWidth} ${colors.accent}, ${shadow.card}`,
    },
  },
  privateSection: { display: 'flex', flexDirection: 'column', gap: space[3], paddingTop: space[3] },
  privateHeading: { paddingInline: space[1] },
  privateTitleLine: { display: 'flex', alignItems: 'center', gap: space[2] },
  privateTitle: {
    margin: 0,
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    fontWeight: 400,
    color: colors.label,
  },
  count: {
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    fontVariantNumeric: 'tabular-nums',
    color: colors.secondaryLabel,
  },
  selectPrompt: {
    paddingInline: space[1],
    paddingBlock: space[8],
    textAlign: 'center',
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
  },
  /** The disclosure is the card's first line; the pointer fills the whole of it. */
  disclosure: {
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    width: '100%',
    margin: 0,
    paddingInline: space[4],
    paddingTop: '10px',
    paddingBottom: space[1],
    borderWidth: 0,
    color: colors.label,
    fontFamily: 'inherit',
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    fontWeight: 400,
    textAlign: 'start',
    cursor: 'pointer',
  },
  disclosureLabel: { flexGrow: 1, minWidth: 0 },
  privateCardHint: {
    margin: 0,
    paddingInline: space[4],
    paddingBottom: '10px',
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
  },
  /** A private machine: a line of the card that opens it. */
  privateRow: {
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    width: '100%',
    margin: 0,
    paddingInline: space[4],
    paddingBlock: '8px',
    borderWidth: 0,
    color: colors.label,
    fontFamily: 'inherit',
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    textAlign: 'start',
    cursor: 'pointer',
  },
  manage: {
    flexShrink: 0,
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
  },
});

export type MachineAgentSettingsProps = {
  selectedMachineId: MachineId | null;
  onSelectedMachineChange: (next: MachineId | null) => void;
  mode?: 'agents' | 'machines';
  ownerFilterUserId?: string | null;
  onOwnerFilterClear?: () => void;
};

const createMachineRequestId = (): string =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

const waitForMonitorSessionRemoval = async (args: {
  runtime: WorkspaceRuntime;
  machineId: MachineId;
  sessionId: SessionId;
  timeoutMs: number;
  timeoutMessage: string;
}): Promise<void> =>
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let unsubscribe: (() => void) | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      unsubscribe?.();
      if (error) reject(error);
      else resolve();
    };

    timeout = setTimeout(() => finish(new Error(args.timeoutMessage)), args.timeoutMs);
    const nextUnsubscribe = args.runtime.subscribeMachineMonitor(args.machineId, (snapshot) => {
      if (snapshot && !snapshot.sessions.some((session) => session.sessionId === args.sessionId)) {
        finish();
      }
    });
    unsubscribe = nextUnsubscribe;
    if (settled) nextUnsubscribe();
    else args.runtime.forceMachineMonitorSample(args.machineId);
  });

async function pingMachineWithRuntime(args: {
  runtime: WorkspaceRuntime;
  workspaceId: WorkspaceId;
  machineId: MachineId;
  timeoutMessage: string;
  failedMessage: string;
}): Promise<number> {
  const requestId = createMachineRequestId();
  const startedAt = performance.now();
  const responsePromise = args.runtime.waitForMachinePingResponse(args.machineId, requestId, {
    timeoutMs: 30000,
  });
  args.runtime.sendControl({
    type: 'machine/ping',
    machineId: args.machineId,
    workspaceId: args.workspaceId,
    requestId,
  });
  const response = await responsePromise;
  if (!response) {
    throw new Error(args.timeoutMessage);
  }
  if (!response.success || response.message !== 'pong') {
    const errorMessage =
      typeof response.error === 'string' && response.error.length > 0
        ? response.error
        : args.failedMessage;
    throw new Error(errorMessage);
  }
  return Math.max(0, Math.round(performance.now() - startedAt));
}

export function MachineAgentSettings(props: MachineAgentSettingsProps) {
  return props.mode === 'machines' ? (
    <MachinesSettingsWithPairing {...props} />
  ) : (
    <MachineAgentSettingsView {...props} machinePairing={null} />
  );
}

/** Machines offers "Add machine"; the request and dialog belong to `MachinePairingHost`. */
function MachinesSettingsWithPairing(props: MachineAgentSettingsProps) {
  const machinePairing = useMachinePairingEntry();
  return <MachineAgentSettingsView {...props} machinePairing={machinePairing} />;
}

function MachineAgentSettingsView({
  selectedMachineId,
  onSelectedMachineChange,
  mode = 'agents',
  ownerFilterUserId = null,
  onOwnerFilterClear,
  machinePairing,
}: MachineAgentSettingsProps & { machinePairing: MachinePairingEntry | null }) {
  const { t } = useTranslation();
  const inSettingsPane = useInSettingsPane();
  const { openSettings } = useOpenSettings();
  const navigate = useNavigate();
  const isMobile = useIsMobile();
  const settingsFold = useMobileSettingsFold();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const lodyAgentEnabled = useAtomValue(lodyAgentFeatureEnabledAtom);
  const authToken = useAtomValue(authTokenAtom);
  const setSettingsDialogOpen = useSetAtom(settingsDialogOpenAtom);
  const sessionMetaCache = useAtomValue(sessionMetaCacheAtom);
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const getConvexErrorMessage = useConvexErrorMessage();
  // Remote daemon restart/upgrade is brokered through the cloud control plane
  // (lifecycle token mint); machine sharing needs workspace members. Both are
  // cloud-only surfaces hidden on the local platform.
  const remoteMachinesAvailable = useAppCapability('remoteMachines');
  const teamSharingAvailable = useAppCapability('teamSharing');
  const { data: session } = useStableSession();
  const { activeOrganization } = useOrganization();
  const members = useMemo(() => activeOrganization?.members ?? [], [activeOrganization?.members]);
  const currentUserId = session?.user?.id ?? null;

  const { machines, accessByMachineId, isLoading } = useVisibleMachineMetas();
  const {
    projects: visibleLocalProjects,
    accessByProjectKey,
    isLoading: visibleLocalProjectsLoading,
  } = useVisibleLocalProjectsFromMachineIndex(
    { machines, accessByMachineId, isLoading },
    { enabled: mode === 'machines' }
  );
  const visibleMachineIdsForAgentConfigs = useMemo(() => [...machines.keys()], [machines]);
  useMachineFlockAgentConfigsForMachineIds(visibleMachineIdsForAgentConfigs);
  const localMachineId = useAtomValue(localMachineIdAtom);
  const onlineMachineIds = useOnlineMachineIds();
  const realOnlineMachineIds = useRealOnlineMachineIds();
  const presumedOnlineMachineIds = useAtomValue(presumedOnlineMachineIdsAtom);
  const {
    machines: cloudMachines,
    machinesById: cloudMachinesById,
    wakingMachineIds: wakingCloudMachineIds,
  } = useWorkspaceCloudMachines();
  const cloudMachinesDeveloperGate = useAtomValue(cloudMachinesDeveloperGateAtom);
  const { access: cloudMachineWorkspaceAccess } = useCloudMachineDeveloperAccess({
    enabled: mode === 'machines' && (cloudMachinesDeveloperGate || cloudMachines.length > 0),
    workspaceId,
  });
  const ensureCloudMachineAwake = useEnsureCloudMachineAwake();
  const startProvisionCloudMachineAction = useCloudAction(
    cloudOperations.cloudMachines.startProvision
  );
  const sleepCloudMachineAction = useCloudAction(cloudOperations.cloudMachines.sleep);
  const updateCloudMachineSpecAction = useCloudAction(cloudOperations.cloudMachines.updateSpec);
  const removeCloudMachineAction = useCloudAction(cloudOperations.cloudMachines.remove);

  const { effectiveMachines, effectiveAccessByMachineId } = useMemo(() => {
    const nextMachines = new Map(machines);
    const nextAccess = new Map(accessByMachineId);
    const serviceOwnerId = workspaceId ? `svc_ws_${workspaceId}` : '';

    const activeCloudIds = new Set<MachineId>();
    for (const cm of cloudMachines) {
      if (
        isReadyCloudMachineLifecycle(cm.lifecycleState) ||
        isProvisioningCloudMachineLifecycle(cm.lifecycleState)
      ) {
        activeCloudIds.add(cm.lodyMachineId as MachineId);
      }
    }

    for (const cm of cloudMachines) {
      const isProvisioning = isProvisioningCloudMachineLifecycle(cm.lifecycleState);
      const isError = isErrorCloudMachineLifecycle(cm.lifecycleState);
      if (!isProvisioning && !(mode === 'machines' && isError)) continue;
      const machineId = cm.lodyMachineId as MachineId;
      if (nextMachines.has(machineId)) continue;
      if (isError && activeCloudIds.has(machineId)) continue;
      nextMachines.set(machineId, {
        id: machineId,
        name: cm.displayName,
        ownerUserId: serviceOwnerId,
        hostType: 'cloud',
        cliVersion: '',
        os: 'linux',
        sessions: [],
        raceLimits: {},
      });
      if (!nextAccess.has(machineId)) {
        nextAccess.set(machineId, {
          machineId,
          ownerUserId: serviceOwnerId,
          sharedWithTeam: true,
          updatedAt: cm.updatedAt,
        });
      }
    }

    return {
      effectiveMachines: nextMachines,
      effectiveAccessByMachineId: nextAccess,
    };
  }, [accessByMachineId, cloudMachines, machines, mode, workspaceId]);

  const allConfigs = useAtomValue(getAllAgentConfigAtom);
  const allSetups = useAtomValue(getAllProviderSetupsAtom);
  useProviderSetupRuntimeProgress(runtime, workspaceId, allSetups);
  const submitConfig = useSetAtom(cmdSubmitAgentConfigAtom);
  const retrySetup = useSetAtom(cmdRetryProviderSetupAtom);
  const deleteConfig = useSetAtom(deleteAgentConfigAtom);
  const deleteSetup = useSetAtom(deleteProviderSetupAtom);

  const [filter, setFilter] = [
    useAtomValue(machineSettingsFilterAtom),
    useSetAtom(machineSettingsFilterAtom),
  ];
  const [mobileMachinePickerOpen, setMobileMachinePickerOpen] = useState(false);
  const [fleetQuery, setFleetQuery] = useState('');
  const [fleetPreset, setFleetPreset] = useState<MachineFleetFilterPreset>('all');
  const [pingLatencyByMachineId, setPingLatencyByMachineId] = useState<Record<string, number>>({});
  const [pingingMachineIds, setPingingMachineIds] = useState<ReadonlySet<string>>(() => new Set());
  const usesDesktopMachineAccordion = !isMobile && mode === 'machines' && remoteMachinesAvailable;
  const effectiveFilter = resolveMachineListFilter(filter, {
    usesDesktopFleet: usesDesktopMachineAccordion,
  });
  const [desktopExpandedMachineId, setDesktopExpandedMachineId] = useState<MachineId | null>(
    selectedMachineId
  );
  const selectionFramesRef = useRef<{ first: number; second: number | null } | null>(null);
  const visibleSelectedMachineId = usesDesktopMachineAccordion
    ? desktopExpandedMachineId
    : selectedMachineId;

  useEffect(() => {
    const frames = selectionFramesRef.current;
    if (frames && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(frames.first);
      if (frames.second !== null) cancelAnimationFrame(frames.second);
      selectionFramesRef.current = null;
    }
    if (usesDesktopMachineAccordion) setDesktopExpandedMachineId(selectedMachineId);
  }, [selectedMachineId, usesDesktopMachineAccordion]);

  useEffect(
    () => () => {
      const frames = selectionFramesRef.current;
      if (!frames || typeof cancelAnimationFrame !== 'function') return;
      cancelAnimationFrame(frames.first);
      if (frames.second !== null) cancelAnimationFrame(frames.second);
    },
    []
  );

  const selectDesktopMachine = useCallback(
    (nextMachineId: MachineId | null) => {
      setDesktopExpandedMachineId(nextMachineId);

      if (typeof requestAnimationFrame !== 'function') {
        onSelectedMachineChange(nextMachineId);
        return;
      }

      const previousFrames = selectionFramesRef.current;
      if (previousFrames) {
        cancelAnimationFrame(previousFrames.first);
        if (previousFrames.second !== null) cancelAnimationFrame(previousFrames.second);
      }

      const frames = { first: 0, second: null as number | null };
      // Keep URL/global selection in sync, but only after the optimistic row has
      // had a chance to paint. The detail body follows the same two-frame gate.
      frames.first = requestAnimationFrame(() => {
        frames.second = requestAnimationFrame(() => {
          selectionFramesRef.current = null;
          onSelectedMachineChange(nextMachineId);
        });
      });
      selectionFramesRef.current = frames;
    },
    [onSelectedMachineChange]
  );

  const canManageOthers = useMemo(
    () => canManageAllMachines(currentUserId, members),
    [currentUserId, members]
  );

  const machineOwnerMap = useMemo(() => {
    const map = new Map<string, MachineTabOwner>();
    for (const member of members) {
      map.set(member.userId, {
        id: member.userId,
        name: member.user?.name || member.user?.email || member.userId,
        image: member.user?.image,
        email: member.user?.email,
      });
    }
    return map;
  }, [members]);

  const { connectedProjectsByMachineId, directoryCountByMachineId } = useMemo(() => {
    const projectsByMachineId = new Map<MachineId, MachineConnectedProject[]>();
    const counts = new Map<MachineId, number>();
    for (const [key, entry] of visibleLocalProjects) {
      const projects = projectsByMachineId.get(entry.machineId) ?? [];
      projects.push({
        key,
        localProjectId: entry.project.id,
        name: entry.project.name,
        rootPath: entry.project.rootPath,
        sharedWithTeam: accessByProjectKey.get(key)?.sharedWithTeam ?? false,
      });
      projectsByMachineId.set(entry.machineId, projects);
      counts.set(entry.machineId, projects.length);
    }
    for (const projects of projectsByMachineId.values()) {
      projects.sort((left, right) => left.name.localeCompare(right.name));
    }
    return {
      connectedProjectsByMachineId: projectsByMachineId,
      directoryCountByMachineId: counts,
    };
  }, [accessByProjectKey, visibleLocalProjects]);

  const agentCountByMachineId = useMemo(() => {
    const counts = new Map<MachineId, number>();
    for (const config of allConfigs) {
      counts.set(config.machineId, (counts.get(config.machineId) ?? 0) + 1);
    }
    return counts;
  }, [allConfigs]);

  const isOwnMachine = useCallback(
    (machine: MachineViewMeta) => {
      if (localMachineId && machine.id === localMachineId) return true;
      const access = effectiveAccessByMachineId.get(machine.id);
      if (currentUserId && access?.ownerUserId === currentUserId) return true;
      return false;
    },
    [currentUserId, effectiveAccessByMachineId, localMachineId]
  );

  const { items: tabItems } = useMemo(() => {
    return buildMachineTabItems({
      machines: effectiveMachines,
      accessByMachineId: effectiveAccessByMachineId,
      onlineMachineIds,
      cloudMachinesById,
      realOnlineMachineIds,
      wakingCloudMachineIds,
      isOwnMachine,
      filter: effectiveFilter,
    });
  }, [
    effectiveMachines,
    effectiveAccessByMachineId,
    onlineMachineIds,
    cloudMachinesById,
    realOnlineMachineIds,
    wakingCloudMachineIds,
    isOwnMachine,
    effectiveFilter,
  ]);

  const allItems = useMemo(() => {
    return buildMachineTabItems({
      machines: effectiveMachines,
      accessByMachineId: effectiveAccessByMachineId,
      onlineMachineIds,
      cloudMachinesById,
      realOnlineMachineIds,
      wakingCloudMachineIds,
      isOwnMachine,
      filter: { onlineOnly: false, mineOnly: false },
    }).items;
  }, [
    effectiveMachines,
    effectiveAccessByMachineId,
    onlineMachineIds,
    cloudMachinesById,
    realOnlineMachineIds,
    wakingCloudMachineIds,
    isOwnMachine,
  ]);
  const machinePills = allItems.map((item) => ({
    id: item.machine.id,
    label: item.machine.name || item.machine.id,
    online: item.isOnline,
    private: !item.sharedWithTeam,
    cloudDisplay: item.cloudDisplay ?? null,
  }));
  const localMachineItems = useMemo(
    () => (localMachineId ? allItems.filter((item) => item.machine.id === localMachineId) : []),
    [allItems, localMachineId]
  );
  // Private machines are set apart only when someone else could use a shared one.
  // In a workspace without other members every machine is private, so all of
  // them belong in the main list rather than behind a "private machines" group.
  const separatesPrivateMachines = members.length > 1;
  const filteredModeItems = useMemo(() => {
    if (mode === 'machines' && separatesPrivateMachines)
      return tabItems.filter((item) => item.sharedWithTeam);
    return tabItems;
  }, [mode, separatesPrivateMachines, tabItems]);
  const modeTotalBeforeFilter = useMemo(() => {
    if (mode === 'machines' && separatesPrivateMachines)
      return allItems.filter((item) => item.sharedWithTeam).length;
    return allItems.length;
  }, [allItems, mode, separatesPrivateMachines]);
  const ownPrivateItems = useMemo(
    () =>
      separatesPrivateMachines ? allItems.filter((item) => item.isOwn && !item.sharedWithTeam) : [],
    [allItems, separatesPrivateMachines]
  );
  // With other members the main list holds only shared machines, so an empty one
  // means nothing is shared yet, not that no machine is connected.
  const emptyMachinesLabel = separatesPrivateMachines
    ? t('settings.machines.noSharedMachines', 'No machines are shared with this workspace yet')
    : t('workspace.machines.empty', 'No machines connected');
  const getAccordionMeta = useCallback(
    (item: MachineTabItem): WorkspaceMachineAccordionMeta => {
      const ownerUserId =
        effectiveAccessByMachineId.get(item.machine.id)?.ownerUserId ??
        item.machine.ownerUserId ??
        null;
      return {
        machine: item.machine,
        isOnline: item.isOnline,
        isLocal: item.machine.id === localMachineId,
        isPrivate: !item.sharedWithTeam,
        owner: ownerUserId ? (machineOwnerMap.get(ownerUserId) ?? null) : null,
        directoryCount: directoryCountByMachineId.get(item.machine.id) ?? 0,
        agentCount: agentCountByMachineId.get(item.machine.id) ?? 0,
        cloudDisplay: item.cloudDisplay ?? null,
      };
    },
    [
      agentCountByMachineId,
      directoryCountByMachineId,
      effectiveAccessByMachineId,
      localMachineId,
      machineOwnerMap,
    ]
  );
  const [ownPrivateExpanded, setOwnPrivateExpanded] = useState(false);
  const openPrivateMachine = useCallback(
    (machineId: MachineId) => {
      if (isMobile && workspaceSlug) {
        void navigate({
          to: '/$workspaceName/settings/machines',
          params: { workspaceName: workspaceSlug },
          search: { machine: machineId },
        });
        return;
      }
      selectDesktopMachine(machineId);
    },
    [isMobile, navigate, selectDesktopMachine, workspaceSlug]
  );
  const openAgentsForMachine = useCallback(
    (machineId: MachineId) => {
      openSettings('agents', { machineId });
    },
    [openSettings]
  );

  // Remote-capable Machines stays inside the filtered visible pool. A local-only
  // platform has no machine selection surface, so it binds directly to the
  // local machine and cannot be blanked by a stale list filter. Agents still
  // renders every machine; remote-capable mobile keeps its list→detail flow.
  const workspaceMachineSelectionPool = useMemo(
    () =>
      buildWorkspaceMachineSelectionPool({
        filteredItems: filteredModeItems,
        allItems,
        selectedMachineId: visibleSelectedMachineId,
      }),
    [allItems, filteredModeItems, visibleSelectedMachineId]
  );
  const selectionPool =
    mode === 'agents'
      ? allItems
      : remoteMachinesAvailable
        ? workspaceMachineSelectionPool
        : localMachineItems;
  const { resolved: resolvedDesktopMachine, nextSelectedMachineId } = useMemo(
    () =>
      resolveDesktopMachineSelection({
        pool: selectionPool,
        selectedMachineId: visibleSelectedMachineId,
        localMachineId,
      }),
    [selectionPool, visibleSelectedMachineId, localMachineId]
  );

  useEffect(() => {
    if (isMobile) return;
    if (effectiveMachines.size === 0) return;
    if (mode === 'machines' && remoteMachinesAvailable && visibleSelectedMachineId === null) return;
    if (nextSelectedMachineId !== visibleSelectedMachineId) {
      if (usesDesktopMachineAccordion) {
        selectDesktopMachine(nextSelectedMachineId);
      } else {
        onSelectedMachineChange(nextSelectedMachineId);
      }
    }
  }, [
    effectiveMachines,
    isMobile,
    mode,
    nextSelectedMachineId,
    onSelectedMachineChange,
    remoteMachinesAvailable,
    selectDesktopMachine,
    usesDesktopMachineAccordion,
    visibleSelectedMachineId,
  ]);

  useEffect(() => {
    if (!isMobile || mode !== 'agents') return;
    const selectableItems = remoteMachinesAvailable ? allItems : localMachineItems;
    if (selectableItems.length === 0) return;
    if (
      selectedMachineId &&
      selectableItems.some((item) => item.machine.id === selectedMachineId)
    ) {
      return;
    }
    onSelectedMachineChange(selectableItems[0]!.machine.id);
  }, [
    allItems,
    isMobile,
    localMachineItems,
    mode,
    onSelectedMachineChange,
    remoteMachinesAvailable,
    selectedMachineId,
  ]);

  const resolvedSelectedMachine: MachineViewMeta | undefined = isMobile
    ? mode === 'agents'
      ? remoteMachinesAvailable
        ? ((selectedMachineId ? effectiveMachines.get(selectedMachineId) : undefined) ??
          allItems[0]?.machine)
        : localMachineItems[0]?.machine
      : !remoteMachinesAvailable
        ? localMachineId
          ? effectiveMachines.get(localMachineId)
          : undefined
        : selectedMachineId
          ? effectiveMachines.get(selectedMachineId)
          : undefined
    : mode === 'machines' && remoteMachinesAvailable && visibleSelectedMachineId === null
      ? undefined
      : resolvedDesktopMachine;
  const credentialState = useLegacyWorkspaceQuery(
    cloudOperations.machineCredentials.getMachineCredentialState,
    mode === 'machines' &&
      workspaceId &&
      resolvedSelectedMachine &&
      isOwnMachine(resolvedSelectedMachine)
      ? { workspaceId, machineId: resolvedSelectedMachine.id }
      : 'skip'
  );
  const revokeMachineCredentialsMutation = useLegacyWorkspaceMutation(
    cloudOperations.machineCredentials.revokeMachineCredentials
  );

  const configsForMachine = useMemo(() => {
    if (!resolvedSelectedMachine) return [] as AgentConfigMeta[];
    return allConfigs
      .filter((c) => c.machineId === resolvedSelectedMachine.id)
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [allConfigs, resolvedSelectedMachine]);
  const setupsForMachine = useMemo(() => {
    if (!resolvedSelectedMachine) return [] as ProviderSetupTask[];
    return allSetups
      .filter((setup) => setup.machineId === resolvedSelectedMachine.id)
      .sort((left, right) => left.createdAt - right.createdAt);
  }, [allSetups, resolvedSelectedMachine]);

  const handleWakeCloudMachine = useCallback(
    async (lodyMachineId: string) => {
      await ensureCloudMachineAwake(lodyMachineId, { reason: 'manual', force: true });
    },
    [ensureCloudMachineAwake]
  );

  const handleSleepCloudMachine = useCallback(
    async (lodyMachineId: string) => {
      if (!workspaceId) return;
      await sleepCloudMachineAction({ workspaceId, lodyMachineId });
    },
    [sleepCloudMachineAction, workspaceId]
  );

  const handleUpdateCloudMachineSpec = useCallback(
    async (lodyMachineId: string, shape: CloudMachineShape) => {
      if (!workspaceId) return;
      await updateCloudMachineSpecAction({
        workspaceId,
        lodyMachineId,
        shape,
        restartNow: true,
      });
    },
    [updateCloudMachineSpecAction, workspaceId]
  );

  const handleRemoveCloudMachine = useCallback(
    async (lodyMachineId: string) => {
      if (!workspaceId) return;
      await removeCloudMachineAction({ workspaceId, lodyMachineId });
      if (resolvedSelectedMachine?.id === lodyMachineId) {
        onSelectedMachineChange(null);
      }
    },
    [onSelectedMachineChange, removeCloudMachineAction, resolvedSelectedMachine?.id, workspaceId]
  );

  const handleRetryCloudMachineProvision = useCallback(
    async (cloudMachine: CloudMachineSummary) => {
      if (!workspaceId) return;
      const result = await startProvisionCloudMachineAction({
        workspaceId,
        displayName: cloudMachine.displayName,
        shape: cloudMachine.shape,
      });
      const nextMachineId = result.machine.lodyMachineId as MachineId;
      if (nextMachineId && nextMachineId !== resolvedSelectedMachine?.id) {
        if (usesDesktopMachineAccordion) {
          selectDesktopMachine(nextMachineId);
        } else {
          onSelectedMachineChange(nextMachineId);
        }
      }
    },
    [
      onSelectedMachineChange,
      resolvedSelectedMachine?.id,
      selectDesktopMachine,
      startProvisionCloudMachineAction,
      usesDesktopMachineAccordion,
      workspaceId,
    ]
  );

  const actions = useMachineActions({
    currentUserId,
    localMachineId,
    canManageAllMachines: canManageOthers,
  });
  const revokeMachineCredentials = useCallback(async () => {
    if (!workspaceId || !resolvedSelectedMachine) return;
    try {
      const result = await revokeMachineCredentialsMutation({
        workspaceId,
        machineId: resolvedSelectedMachine.id,
      });
      toast.success(
        t('settings.devices.credentials.revoked', '{{count}} machine credential revoked', {
          count: result.revokedCount,
        })
      );
    } catch (error) {
      toast.error(
        getConvexErrorMessage(
          error,
          t('settings.devices.credentials.revokeFailed', 'Failed to revoke access')
        )
      );
      // Rethrow so callers (e.g. the revoke confirm dialog) can tell failure from
      // success — the error toast is surfaced here, exactly once.
      throw error;
    }
  }, [
    getConvexErrorMessage,
    resolvedSelectedMachine,
    revokeMachineCredentialsMutation,
    t,
    workspaceId,
  ]);

  const [dialogMode, setDialogMode] = useState<AgentConfigDialogMode | null>(null);
  // The provider dialog targets whichever machine's accordion row opened it,
  // decoupled from any single "selected machine" now that desktop lists them all.
  const [dialogMachineId, setDialogMachineId] = useState<MachineId | null>(null);
  const dialogMachine = dialogMachineId ? effectiveMachines.get(dialogMachineId) : undefined;
  // The dialog's open bit lives apart from its mode/machine: the root must be
  // mounted while closed for Base UI to report `starting`/`ending`, or neither
  // transition ever plays — a dialog mounted already-open renders in its final
  // state on the first frame, and one unmounted on close vanishes mid-fade.
  const [dialogOpen, setDialogOpen] = useState(false);
  const dialogMachineAvailable = !!dialogMachine;
  // Opening happens one commit after the root mounts, for the same reason.
  useLayoutEffect(() => {
    if (dialogMode && dialogMachineAvailable) setDialogOpen(true);
  }, [dialogMode, dialogMachineAvailable]);
  // Compare and update each machine within its own release channel.
  const [latestByChannel, setLatestByChannel] = useState<Partial<
    Record<DaemonChannel, string>
  > | null>(null);
  const [managedUpdateObservation, setManagedUpdateObservation] = useState<{
    machineId: MachineId;
    status: ManagedDaemonUpdateStatus | null | undefined;
  } | null>(null);
  const selectedManagedUpdate =
    managedUpdateObservation?.machineId === resolvedSelectedMachine?.id
      ? managedUpdateObservation?.status
      : null;
  const observedMachineId = resolvedSelectedMachine?.id;
  const receiveManagedUpdate = useCallback(
    (status: ManagedDaemonUpdateStatus | null | undefined) => {
      if (!observedMachineId) return;
      setManagedUpdateObservation((current) => ({
        machineId: observedMachineId,
        status:
          status === undefined && current?.machineId === observedMachineId && current.status
            ? { ...current.status, phase: 'unconfirmed' }
            : status,
      }));
    },
    [observedMachineId]
  );

  const workspaceSecurity = useWorkspaceSecurityContext(workspaceId);
  const legacyQueriesEnabled = workspaceSecurity.mode === 'plaintext';
  const sharedWithTeam = resolvedSelectedMachine
    ? (effectiveAccessByMachineId.get(resolvedSelectedMachine.id)?.sharedWithTeam ?? false)
    : false;
  const isLocal = !!resolvedSelectedMachine && resolvedSelectedMachine.id === localMachineId;
  const isOwn = resolvedSelectedMachine ? isOwnMachine(resolvedSelectedMachine) : false;
  const selectedMachineAccess = resolvedSelectedMachine
    ? resolveMachineAccess({
        machineId: resolvedSelectedMachine.id,
        machineOwnerUserId: resolvedSelectedMachine.ownerUserId,
        currentUserId,
        localMachineId,
        security: workspaceSecurity,
        shareEvidence: {
          kind: 'visibility_row',
          access: effectiveAccessByMachineId.get(resolvedSelectedMachine.id),
        },
        isWorkspaceAdmin: canManageOthers,
      })
    : null;
  const selectedCanManageResources = isOwn || selectedMachineAccess?.canManageResources === true;
  const selectedShowReadOnlyBadge = isOwn
    ? false
    : (selectedMachineAccess?.showReadOnlyBadge ?? true);
  const selectedIsOnline =
    !!resolvedSelectedMachine && presumedOnlineMachineIds.has(resolvedSelectedMachine.id);
  const selectedRealIsOnline =
    !!resolvedSelectedMachine && realOnlineMachineIds.has(resolvedSelectedMachine.id);
  const selectedCloudMachine = resolvedSelectedMachine
    ? (cloudMachinesById.get(resolvedSelectedMachine.id) ?? null)
    : null;
  const selectedIsCloudWaking =
    !!resolvedSelectedMachine && wakingCloudMachineIds.has(resolvedSelectedMachine.id);
  const selectedIsCloudProvisioning = Boolean(
    selectedCloudMachine && isProvisioningCloudMachineLifecycle(selectedCloudMachine.lifecycleState)
  );
  const selectedCloudDisplay = selectedCloudMachine
    ? buildCloudMachineDisplayInfo({
        cloudMachine: selectedCloudMachine,
        isRealOnline: selectedRealIsOnline,
        isWaking: selectedIsCloudWaking,
      })
    : null;

  const selectedEffectiveRpcOnline =
    selectedIsOnline && (!selectedCloudMachine || selectedRealIsOnline);
  const canManageSelectedCloudCompute = Boolean(selectedMachineAccess?.canManageCloudCompute);
  const cloudMachineDetailProps = selectedCloudMachine
    ? {
        cloudMachine: selectedCloudMachine,
        cloudMachineControlsEnabled: true,
        cloudAllowedShapes: cloudMachineWorkspaceAccess?.allowedShapes,
        isRealOnline: selectedRealIsOnline,
        isCloudWaking: selectedIsCloudWaking,
        onWakeCloudMachine: handleWakeCloudMachine,
        onRetryCloudMachineProvision: handleRetryCloudMachineProvision,
        onSleepCloudMachine: canManageSelectedCloudCompute ? handleSleepCloudMachine : undefined,
        onUpdateCloudMachineSpec: canManageSelectedCloudCompute
          ? handleUpdateCloudMachineSpec
          : undefined,
        onRemoveCloudMachine: canManageSelectedCloudCompute ? handleRemoveCloudMachine : undefined,
      }
    : undefined;
  const ownerName = resolvedSelectedMachine
    ? (machineOwnerMap.get(
        effectiveAccessByMachineId.get(resolvedSelectedMachine.id)?.ownerUserId ??
          resolvedSelectedMachine.ownerUserId ??
          ''
      )?.name ?? null)
    : null;
  const providerUnavailableReason = useAgentManagementReason(resolvedSelectedMachine, ownerName);
  const selectedCanDelete =
    !!resolvedSelectedMachine &&
    canDeleteOfflineMachine({
      machine: resolvedSelectedMachine,
      isOnline: selectedIsOnline,
      currentUserId,
      localMachineId,
      canManageAllMachines: canManageOthers,
    });
  const selectedCanManageLifecycle =
    legacyQueriesEnabled &&
    remoteMachinesAvailable &&
    !!resolvedSelectedMachine &&
    !!currentUserId &&
    selectedMachineAccess?.ownerUserId === currentUserId;
  // Probed for the single selected machine (both mobile detail + desktop pills).
  const selectedSupportsManagedUpdates = machineSupportsProtocolCapability(
    resolvedSelectedMachine,
    MACHINE_PROTOCOL_CAPABILITIES.managedDaemonUpdates,
    1
  );
  const selectedLifecycleCapability = useMachineLifecycleCapability({
    machineId: resolvedSelectedMachine?.id ?? null,
    enabled: selectedCanManageLifecycle && selectedEffectiveRpcOnline,
    onUpdateStatus: receiveManagedUpdate,
    supportsUpdateStatus: selectedSupportsManagedUpdates,
  });
  const selectedCanRemoteRestart =
    selectedCanManageLifecycle &&
    selectedEffectiveRpcOnline &&
    selectedLifecycleCapability?.canRemoteRestart === true;
  const selectedCanRemoteUpgrade =
    selectedSupportsManagedUpdates &&
    selectedCanManageLifecycle &&
    selectedEffectiveRpcOnline &&
    selectedLifecycleCapability?.canRemoteUpgrade === true;
  const { checkBinaryStatus, installBinary } = useMachineAcpBinaryActions(runtime, workspaceId);

  const batchUpdateMachines = useMemo((): BatchUpdateMachine[] => {
    const running = new Map<string, number>();
    for (const meta of Object.values(sessionMetaCache)) {
      if (!meta?.machineId) continue;
      const type = meta.status?.type;
      if (type === 'running' || type === 'requestPermission')
        running.set(meta.machineId, (running.get(meta.machineId) ?? 0) + 1);
    }
    return allItems
      .filter((item) => item.isOwn)
      .map((item) => ({
        id: item.machine.id,
        name: item.machine.name || item.machine.id,
        isOwn: true,
        isOnline: presumedOnlineMachineIds.has(item.machine.id),
        os: item.machine.os,
        cliVersion: item.machine.cliVersion,
        supportsManagedUpdates: machineSupportsProtocolCapability(
          item.machine,
          MACHINE_PROTOCOL_CAPABILITIES.managedDaemonUpdates,
          1
        ),
        runningSessionCount: running.get(item.machine.id) ?? 0,
      }));
  }, [allItems, presumedOnlineMachineIds, sessionMetaCache]);
  const outdatedMachines = useMemo(
    () =>
      batchUpdateMachines.filter(
        (machine) =>
          machine.isOnline && !!newerReleaseForMachine(machine.cliVersion, latestByChannel)
      ),
    [batchUpdateMachines, latestByChannel]
  );
  const { canOfferRelease, readIntelMac } = useIntelMacMachines(
    outdatedMachines,
    checkBinaryStatus
  );
  const selectedLatestVersion =
    resolvedSelectedMachine && canOfferRelease(resolvedSelectedMachine)
      ? newerReleaseForMachine(resolvedSelectedMachine.cliVersion, latestByChannel)
      : undefined;
  const selectedDaemonUpdate =
    selectedCanRemoteUpgrade && resolvedSelectedMachine?.cliVersion && selectedLatestVersion
      ? {
          currentVersion: resolvedSelectedMachine.cliVersion,
          latestVersion: selectedLatestVersion,
        }
      : undefined;
  const machineMonitor = useMachineMonitor({
    machineId: resolvedSelectedMachine?.id ?? null,
    enabled: mode !== 'agents',
    online: selectedEffectiveRpcOnline,
  });
  const monitorSessionMetas = useMemo(() => Object.values(sessionMetaCache), [sessionMetaCache]);
  const openMonitorSession = useCallback(
    (monitoredSession: AcpSessionMonitorSnapshot) => {
      const meta = monitorSessionMetas.find((entry) => entry.id === monitoredSession.sessionId);
      const parentSessionId =
        meta?.parentSessionId ?? monitoredSession.parentSessionId ?? monitoredSession.sessionId;
      const activeWorkspaceSlug = activeOrganization?.slug;
      if (!activeWorkspaceSlug) return;
      setSettingsDialogOpen(false);
      void navigate({
        to: '/$workspaceName/sessions/$sessionId',
        params: { workspaceName: activeWorkspaceSlug, sessionId: parentSessionId },
        search: {
          tab: formatSessionTabSearch(monitoredSession.sessionId, parentSessionId),
        },
      });
    },
    [activeOrganization?.slug, monitorSessionMetas, navigate, setSettingsDialogOpen]
  );
  const terminateMonitorSession = useCallback(
    async (machine: MachineViewMeta, monitoredSession: AcpSessionMonitorSnapshot) => {
      if (!runtime) {
        throw new Error(
          t('settings.devices.sessions.terminateUnavailable', 'Machine is unavailable')
        );
      }
      const response = await runtime.requestSessionTerminate(
        machine.id,
        monitoredSession.sessionId,
        { timeoutMs: 30_000 }
      );
      if (!response?.success) {
        throw new Error(
          response?.error ??
            t('settings.devices.sessions.terminateFailed', 'Failed to terminate ACP process')
        );
      }
      await waitForMonitorSessionRemoval({
        runtime,
        machineId: machine.id,
        sessionId: monitoredSession.sessionId,
        timeoutMs: 15_000,
        timeoutMessage: t(
          'settings.devices.sessions.terminateStillPresent',
          'The ACP process is still present in machine monitoring'
        ),
      });
    },
    [runtime, t]
  );

  const [batchUpdateOpen, setBatchUpdateOpen] = useState(false);
  useEffect(() => {
    // Feeds remote upgrade affordances only; refreshed in place by the batch dialog.
    if (!remoteMachinesAvailable) return undefined;
    let cancelled = false;
    void Promise.all(
      (['stable', 'next', 'nightly'] as const).map(async (channel) => {
        const result = await fetchLatestDaemonVersion(channel);
        return [channel, result.ok ? result.latestVersion : undefined] as const;
      })
    ).then((entries) => {
      if (cancelled) return;
      setLatestByChannel(Object.fromEntries(entries.filter((entry) => entry[1] !== undefined)));
    });
    return () => {
      cancelled = true;
    };
  }, [remoteMachinesAvailable, batchUpdateOpen]);

  const refreshCapabilities = useRefreshMachineAcpCapabilities();

  const pingMachine = useCallback(
    (machineId: MachineId): Promise<number> => {
      if (!runtime || !workspaceId) {
        return Promise.reject(
          new Error(
            t('chat.validation.missingContext', 'Workspace context is missing, please retry.')
          )
        );
      }

      return pingMachineWithRuntime({
        runtime,
        workspaceId,
        machineId,
        timeoutMessage: t('settings.agent.machinePing.timeout', 'Ping timed out'),
        failedMessage: t('settings.agent.machinePing.failed', 'Ping failed'),
      });
    },
    [runtime, t, workspaceId]
  );

  const requestMachineLifecycle = useCallback(
    async (args: {
      machineId: MachineId;
      action: MachineLifecycleAction;
      targetVersion?: string;
      upgrade?: ManagedDaemonUpgradeOptions;
      restoreMachineId?: MachineId;
    }) => {
      if (!runtime || !workspaceId || !authToken) {
        throw new Error(
          t('chat.validation.missingContext', 'Workspace context is missing, please retry.')
        );
      }

      const requestId = createMachineRequestId();
      const minted = await mintMachineLifecycleRequestToken({
        workspaceId,
        machineId: args.machineId,
        action: args.action,
        requestId,
        targetVersion: args.targetVersion,
        upgrade: args.upgrade,
        restoreMachineId: args.restoreMachineId,
        sessionToken: authToken,
      });
      if (!minted.ok) {
        throw new Error(minted.error);
      }

      if (args.action === 'restart') {
        const responsePromise = runtime.waitForMachineRestartResponse(args.machineId, requestId, {
          timeoutMs: 30000,
        });
        runtime.sendControl({
          type: 'machine/restart',
          restoreMachineId: args.restoreMachineId,
          machineId: args.machineId,
          workspaceId,
          requesterUserId: minted.requesterUserId,
          requestToken: minted.requestToken,
          requestId,
        });
        const response = await responsePromise;
        if (!response) {
          throw new Error(
            t('settings.agent.machineLifecycle.restartTimeout', 'Restart request timed out')
          );
        }
        if (!response.success || !response.accepted) {
          throw new Error(
            response.error ||
              t('settings.agent.machineLifecycle.restartFailed', 'Restart request failed')
          );
        }
        return;
      }

      const responsePromise = runtime.waitForMachineUpgradeResponse(args.machineId, requestId, {
        timeoutMs: 12 * 60_000,
      });
      runtime.sendControl({
        type: 'machine/upgrade',
        machineId: args.machineId,
        workspaceId,
        requesterUserId: minted.requesterUserId,
        requestToken: minted.requestToken,
        requestId,
        targetVersion: args.targetVersion,
        upgrade: args.upgrade,
      });
      const response = await responsePromise;
      if (!response) {
        throw new Error(
          t('settings.agent.machineLifecycle.upgradeTimeout', 'Update request timed out')
        );
      }
      if (!response.success || !response.accepted) {
        throw new Error(
          response.error ||
            t('settings.agent.machineLifecycle.upgradeFailed', 'Update request failed')
        );
      }
    },
    [authToken, runtime, t, workspaceId]
  );

  const restartMachine = useCallback(
    async (machineId: MachineId) => {
      await requestMachineLifecycle({ machineId, action: 'restart' });
    },
    [requestMachineLifecycle]
  );

  const restoreMachineIdentity = useCallback(
    async (machineId: MachineId, restoreMachineId: MachineId) => {
      await requestMachineLifecycle({ machineId, action: 'restart', restoreMachineId });
    },
    [requestMachineLifecycle]
  );
  const restoreIdentityProps = {
    onRestoreIdentity:
      isOwn &&
      selectedCanRemoteRestart &&
      machineSupportsProtocolCapability(
        resolvedSelectedMachine,
        MACHINE_PROTOCOL_CAPABILITIES.machineIdentityRestore,
        1
      )
        ? restoreMachineIdentity
        : undefined,
    restoreIdentityCandidates: getMachineIdentityRestoreCandidates({
      allItems,
      accessByMachineId,
      currentUserId,
    }),
  };

  const upgradeMachine = useCallback(
    async (
      machineId: MachineId,
      targetVersion: string,
      switchPolicy: 'when-idle' | 'immediate' = 'when-idle'
    ) => {
      await requestMachineLifecycle({
        machineId,
        action: 'upgrade',
        targetVersion,
        upgrade: {
          protocol: 1,
          channel: daemonChannelOfVersion(targetVersion),
          switchPolicy,
          confirmChannelChange: true,
          confirmDowngrade: true,
        },
      });
    },
    [requestMachineLifecycle]
  );

  const probeBatchMachine = useCallback(
    async (machineId: string): Promise<BatchUpdateProbe> => {
      if (!runtime || !workspaceId) return { lifecycle: null };
      const machine = batchUpdateMachines.find((entry) => entry.id === machineId);
      const responsePromise = runtime.waitForMachineStatusResponse(machineId as MachineId, {
        timeoutMs: 30000,
      });
      runtime.sendControl({
        type: 'machine/status',
        machineId: machineId as MachineId,
        workspaceId,
        ...(machine?.supportsManagedUpdates ? { includeDaemonUpdate: true } : {}),
      });
      const response = await responsePromise;
      // A daemon that fails to collect resources still reports its lifecycle.
      if (response?.success || response?.lifecycle)
        return {
          lifecycle: response.lifecycle ?? null,
          update: response.daemonUpdate,
          intelMac: machine ? await readIntelMac(machine) : false,
        };
      // The read never got an answer: the dialog retries it and shows the cause.
      throw new Error(response?.error ?? 'timeout: Machine status request timed out');
    },
    [batchUpdateMachines, readIntelMac, runtime, workspaceId]
  );
  const requestBatchUpgrade = useCallback(
    async (
      machineId: string,
      target: string,
      policy: 'when-idle' | 'immediate',
      channel: 'stable' | 'next' | 'nightly'
    ) => {
      await requestMachineLifecycle({
        machineId: machineId as MachineId,
        action: 'upgrade',
        targetVersion: target,
        upgrade: batchUpgradeOptions(channel, policy),
      });
    },
    [requestMachineLifecycle]
  );

  const handleRefreshConfig = useCallback<ProviderRefreshHandler>(
    (config, options) =>
      refreshCapabilities({
        machineId: config.machineId,
        configId: config.id,
        runtimeOverrides: config.runtimeOverrides,
        readModelOptions: true,
        onModelOptionsProgress: options?.onModelOptionsProgress,
        onBinaryProgress: options?.onBinaryProgress,
      }),
    [refreshCapabilities]
  );

  const openCreateDialog = useCallback(
    (machine: MachineViewMeta, initialForm?: Partial<AgentConfigFormData>) => {
      setDialogMachineId(machine.id);
      setDialogMode(initialForm ? { kind: 'create', initialForm } : { kind: 'create' });
    },
    []
  );

  const showEditDialog = useCallback((machine: MachineViewMeta, mode: AgentConfigDialogMode) => {
    setDialogMachineId(machine.id);
    setDialogMode(mode);
  }, []);
  const dialogModeRef = useRef(dialogMode);
  dialogModeRef.current = dialogMode;
  const reopenDialog = (mode: AgentConfigDialogMode) => {
    if (dialogModeRef.current || !dialogMachineId) return false;
    setDialogMachineId(dialogMachineId);
    setDialogMode(mode);
    return true;
  };
  const { openEditor, reviewDialog } = useAgentEditor(showEditDialog);
  const openEditDialog = useCallback(
    async (machine: MachineViewMeta, config: AgentConfigMeta) => {
      void ensureCloudMachineAwake(machine.id, { reason: 'send', skipIfRealOnline: true });
      if (
        lodyAgentEnabled &&
        config.cliType === 'builtin' &&
        config.agentType === 'sorbet' &&
        !config.needsReview
      ) {
        openSettings('lody-agent', { machineId: machine.id });
        return;
      }
      await openEditor(machine, config);
    },
    [ensureCloudMachineAwake, lodyAgentEnabled, openEditor, openSettings]
  );

  const [actionIntent, setActionIntent] = useAtom(settingsActionIntentAtom);
  useEffect(() => {
    if (mode !== 'agents' || !actionIntent || actionIntent.action.tab !== 'agents') return;
    if (isLoading && machines.size === 0) return;
    const act = actionIntent.action;
    if (act.kind === 'settings' && !act.create && !act.configId) {
      setActionIntent(null);
      return;
    }
    if (machines.size === 0) {
      setActionIntent(null);
      return;
    }
    const canManageTargetMachine = (targetMachine: MachineViewMeta) =>
      isOwnMachine(targetMachine) ||
      resolveMachineAccess({
        machineId: targetMachine.id,
        machineOwnerUserId: targetMachine.ownerUserId,
        currentUserId,
        localMachineId,
        security: workspaceSecurity,
        shareEvidence: {
          kind: 'visibility_row',
          access: effectiveAccessByMachineId.get(targetMachine.id),
        },
      }).canManageResources;
    if (act.kind === 'add-provider') {
      setActionIntent(null);
      if (
        resolvedSelectedMachine &&
        canManageTargetMachine(resolvedSelectedMachine) &&
        !providerUnavailableReason
      ) {
        openCreateDialog(resolvedSelectedMachine);
      }
      return;
    }
    if (act.configId) {
      const config = allConfigs.find(
        (item) => item.id === act.configId && (!act.machineId || item.machineId === act.machineId)
      );
      if (!config) {
        if (!isLoading) setActionIntent(null);
        return;
      }
      const targetMachine = machines.get(config.machineId);
      if (!targetMachine) {
        setActionIntent(null);
        return;
      }
      if (resolvedSelectedMachine?.id !== targetMachine.id) {
        onSelectedMachineChange(targetMachine.id);
        return;
      }
      setActionIntent(null);
      if (canManageTargetMachine(targetMachine) && !providerUnavailableReason) {
        void openEditDialog(targetMachine, config);
      }
      return;
    }
    if (act.create) {
      const targetMachine = act.machineId
        ? machines.get(act.machineId as MachineId)
        : resolvedSelectedMachine;
      if (!targetMachine) {
        setActionIntent(null);
        return;
      }
      if (resolvedSelectedMachine?.id !== targetMachine.id) {
        onSelectedMachineChange(targetMachine.id);
        return;
      }
      setActionIntent(null);
      if (!canManageTargetMachine(targetMachine) || providerUnavailableReason) return;
      const initialForm = buildCreateFormFromLinkTarget(act.create, t);
      if (initialForm) {
        openCreateDialog(targetMachine, initialForm);
      }
    }
  }, [
    actionIntent,
    allConfigs,
    currentUserId,
    effectiveAccessByMachineId,
    isLoading,
    isOwnMachine,
    localMachineId,
    machines,
    mode,
    onSelectedMachineChange,
    openCreateDialog,
    openEditDialog,
    providerUnavailableReason,
    resolvedSelectedMachine,
    setActionIntent,
    t,
    workspaceSecurity,
  ]);

  const handleDialogSubmit = useCallback(
    async (payload: AgentConfigSubmitPayload) => {
      if (!dialogMachineId || !dialogMode) return undefined;
      if (dialogMode.kind === 'create') {
        const config: AgentConfigMeta = {
          id: payload.id,
          codexAuth: payload.codexAuth,
          accountProfile: payload.accountProfile,
          profileSharedAssets: payload.profileSharedAssets,
          name: payload.name,
          description: payload.description,
          cliType: payload.cliType,
          agentType: payload.agentType,
          customAcp: payload.customAcp,
          runtimeOverrides: payload.runtimeOverrides,
          magpieGatewayUrl: payload.magpieGatewayUrl,
          env: payload.env,
          prompt: payload.prompt,
          titleGeneration: payload.titleGeneration,
          brandId: payload.brandId,
          machineId: dialogMachineId,
        };
        return await submitConfig({
          config,
          isNew: true,
          setup: payload.backgroundSetup,
          edit: payload.edit,
        });
      }
      return await submitConfig({
        config: {
          id: dialogMode.config.id as AgentConfigId,
          codexAuth: payload.codexAuth,
          accountProfile: payload.accountProfile,
          profileSharedAssets: payload.profileSharedAssets,
          machineId: dialogMode.config.machineId,
          name: payload.name,
          description: payload.description,
          cliType: payload.cliType,
          agentType: payload.agentType,
          customAcp: payload.customAcp,
          runtimeOverrides: payload.runtimeOverrides,
          magpieGatewayUrl: payload.magpieGatewayUrl,
          env: payload.env,
          prompt: payload.prompt,
          titleGeneration: payload.titleGeneration,
          brandId: payload.brandId,
          sessionDefaults: payload.sessionDefaults ?? dialogMode.config.sessionDefaults,
        },
        isNew: false,
        edit: payload.edit,
      });
    },
    [dialogMachineId, dialogMode, submitConfig]
  );

  const handleRetrySetup = useCallback(
    async (setup: ProviderSetupTask) => {
      try {
        await retrySetup(setup.id);
      } catch (error) {
        toast.error(t('settings.agent.setup.retryFailed', 'Could not retry provider setup'), {
          description: machineAgentErrorMessage(error, t),
        });
        throw error;
      }
    },
    [retrySetup, t]
  );

  const handleDeleteSetup = useCallback(
    async (setup: ProviderSetupTask) => {
      try {
        await deleteSetup(setup.id);
      } catch (error) {
        toast.error(t('settings.agent.setup.deleteFailed', 'Could not cancel provider setup'), {
          description: machineAgentErrorMessage(error, t),
        });
        throw error;
      }
    },
    [deleteSetup, t]
  );

  const handleDeleteConfig = useCallback(
    async (config: AgentConfigMeta) => {
      void ensureCloudMachineAwake(config.machineId, { reason: 'send', skipIfRealOnline: true });
      try {
        await deleteConfig(config.id);
      } catch (error) {
        console.error('Failed to delete agent config:', error);
        toast.error(t('agents.deleteConfigError', 'Failed to delete configuration'), {
          description: machineAgentErrorMessage(error, t),
        });
        throw error;
      }
    },
    [deleteConfig, ensureCloudMachineAwake, t]
  );

  const hasMachines = effectiveMachines.size > 0;

  const cloudAgentStatusNotice =
    mode === 'agents' && selectedCloudMachine && selectedIsCloudProvisioning ? (
      <div {...stylex.props(surface.formBlock, styles.banner)}>
        <Spinner size="small" />
        <div>
          <div>{formatCloudMachineProvisionStage(selectedCloudMachine.provisionStage, t)}</div>
          <div>
            {t(
              'cloudMachines.provisioning.agentsPendingHint',
              'Agent configuration will become available once this cloud machine finishes creating.'
            )}
          </div>
        </div>
      </div>
    ) : mode === 'agents' &&
      selectedCloudMachine &&
      selectedCloudDisplay?.displayState === 'waking' ? (
      <div {...stylex.props(surface.formBlock, styles.banner)}>
        <Spinner size="small" />
        {t('cloudMachines.wakingIndicator', 'Waking cloud machine…')}
      </div>
    ) : null;

  const configDialog =
    dialogMode && dialogMachine ? (
      <AgentConfigDialog
        open={dialogOpen}
        onOpenChange={(open) => {
          if (!open) setDialogOpen(false);
        }}
        onOpenChangeComplete={(open) => {
          // Mode and machine outlive `open` so the panel's real content is
          // still there while it fades out; they clear once it has left.
          if (!open) {
            setDialogMode(null);
            setDialogMachineId(null);
          }
        }}
        mode={dialogMode}
        machine={dialogMachine}
        existingConfigs={allConfigs.filter((c) => c.machineId === dialogMachine.id)}
        onSubmit={handleDialogSubmit}
        onReopen={reopenDialog}
        onRefreshCapabilities={refreshCapabilities}
        onScanPiExtensions={
          runtime
            ? ({ machineId, configId }) =>
                runtime.requestMachinePiExtensions(machineId, { configId })
            : undefined
        }
        onCheckBinaryStatus={checkBinaryStatus}
        onInstallBinary={installBinary}
      />
    ) : null;

  const dialog = (
    <>
      {configDialog}
      {reviewDialog}
    </>
  );

  const handleInlinePing = useCallback(
    async (machineId: MachineId) => {
      if (pingingMachineIds.has(machineId)) return;
      setPingingMachineIds((prev) => new Set(prev).add(machineId));
      try {
        const latencyMs = await pingMachine(machineId);
        setPingLatencyByMachineId((prev) => ({ ...prev, [machineId]: latencyMs }));
      } catch (error) {
        toast.error(t('settings.agent.machinePing.failed', 'Failed to ping machine'), {
          description: error instanceof Error ? error.message : String(error),
        });
      } finally {
        setPingingMachineIds((prev) => {
          const next = new Set(prev);
          next.delete(machineId);
          return next;
        });
      }
    },
    [pingMachine, pingingMachineIds, t]
  );

  // Badge shows a newer release in the machine's channel; remote eligibility is checked on open.
  const updateMachineIds = useMemo(
    () => new Set(outdatedMachines.filter(canOfferRelease).map((machine) => machine.id)),
    [canOfferRelease, outdatedMachines]
  );
  const allFleetItems = useMemo(
    () =>
      separatesPrivateMachines
        ? [...workspaceMachineSelectionPool, ...ownPrivateItems]
        : workspaceMachineSelectionPool,
    [ownPrivateItems, separatesPrivateMachines, workspaceMachineSelectionPool]
  );
  const filteredFleetShared = useMemo(
    () =>
      filterMachineFleetItems(
        separatesPrivateMachines
          ? workspaceMachineSelectionPool.filter((item) => item.sharedWithTeam)
          : workspaceMachineSelectionPool,
        {
          preset: fleetPreset,
          query: fleetQuery,
          ownerUserId: ownerFilterUserId ?? undefined,
          ownerByUserId: machineOwnerMap,
        }
      ),
    [
      fleetPreset,
      fleetQuery,
      ownerFilterUserId,
      machineOwnerMap,
      separatesPrivateMachines,
      workspaceMachineSelectionPool,
    ]
  );
  const filteredFleetPrivate = useMemo(
    () =>
      separatesPrivateMachines
        ? filterMachineFleetItems(ownPrivateItems, {
            preset: fleetPreset,
            query: fleetQuery,
            ownerUserId: ownerFilterUserId ?? undefined,
            ownerByUserId: machineOwnerMap,
          })
        : [],
    [
      fleetPreset,
      fleetQuery,
      ownerFilterUserId,
      machineOwnerMap,
      ownPrivateItems,
      separatesPrivateMachines,
    ]
  );

  if (isLoading && !hasMachines) {
    return (
      <div {...stylex.props(inSettingsPane && surface.container, styles.centered)}>
        <Spinner size="small" />
        {t('workspace.machines.loadingVisibility', 'Loading machines')}
      </div>
    );
  }

  if (!hasMachines) {
    if (machinePairing) {
      return (
        <div {...stylex.props(inSettingsPane && surface.container, styles.page)}>
          <SettingsEmptyState
            title={t('workspace.machines.empty', 'No machines connected')}
            description={
              machinePairing.unavailableReason
                ? formatMachinePairingUnavailableReason(machinePairing.unavailableReason, t)
                : t(
                    'settings.machines.addMachine.emptyDescription',
                    'Connect a server or another computer with one command.'
                  )
            }
            action={
              <AddMachineButton
                unavailableReason={machinePairing.unavailableReason}
                onClick={() => machinePairing.open()}
              />
            }
          />
        </div>
      );
    }
    return (
      <div {...stylex.props(inSettingsPane && surface.container, styles.centered)}>
        {t('workspace.machines.empty', 'No machines connected')}
      </div>
    );
  }

  // Mobile Agents keeps machine selection and providers on one page. Machines
  // retains its list → detail navigation because the detail owns device controls.
  if (isMobile) {
    if (mode === 'agents') {
      const fold = remoteMachinesAvailable && resolvedSelectedMachine ? settingsFold : null;
      return (
        <div {...stylex.props(styles.column, styles.fill, !fold && styles.scroll)}>
          <MobileSettingsFoldContext.Provider value={fold}>
            <MobileSettingsFoldPanels
              upper={
                <>
                  <div {...stylex.props(styles.mobileBody)}>
                    {remoteMachinesAvailable && resolvedSelectedMachine ? (
                      <MobileSettingsSection title={t('settings.tabs.machines', 'Machines')}>
                        <MobileSettingsRow
                          label={
                            <div {...stylex.props(styles.machineLabel)}>
                              {selectedCloudDisplay ? (
                                <CloudMachineStatusIndicator
                                  displayState={selectedCloudDisplay.displayState}
                                  size="sm"
                                />
                              ) : (
                                <span
                                  aria-hidden
                                  {...stylex.props(
                                    styles.dot,
                                    selectedIsOnline && styles.dotOnline
                                  )}
                                />
                              )}
                              <span {...stylex.props(styles.machineName)}>
                                {resolvedSelectedMachine.name || resolvedSelectedMachine.id}
                              </span>
                              {selectedCloudDisplay ? (
                                <CloudMachineSpecBadge shape={selectedCloudDisplay.shape} />
                              ) : null}
                            </div>
                          }
                          helper={
                            <span>
                              {selectedCloudDisplay
                                ? formatCloudMachineDisplayStateLabel(
                                    selectedCloudDisplay.displayState,
                                    t
                                  )
                                : selectedIsOnline
                                  ? t('workspace.machines.online', 'Online')
                                  : t('workspace.machines.offline', 'Offline')}
                              {isLocal
                                ? ` · ${t('workspace.machines.thisDevice', 'This machine')}`
                                : ''}
                            </span>
                          }
                          onClick={() => setMobileMachinePickerOpen(true)}
                          trailing={<ChevronRight {...stylex.props(styles.icon16)} />}
                        />
                      </MobileSettingsSection>
                    ) : null}
                  </div>
                </>
              }
              lower={
                <div {...stylex.props(styles.mobileBody)}>
                  {cloudAgentStatusNotice ? (
                    <div {...stylex.props(styles.bannerSlot)}>{cloudAgentStatusNotice}</div>
                  ) : null}
                  {resolvedSelectedMachine && !selectedIsCloudProvisioning ? (
                    <MachineProvidersSection
                      key={resolvedSelectedMachine.id}
                      variant="mobile-list"
                      machine={resolvedSelectedMachine}
                      ownerName={ownerName}
                      configs={configsForMachine}
                      setups={setupsForMachine}
                      onAddConfig={() => openCreateDialog(resolvedSelectedMachine)}
                      onEditConfig={(config) => openEditDialog(resolvedSelectedMachine, config)}
                      onDeleteConfig={handleDeleteConfig}
                      onRefreshConfig={handleRefreshConfig}
                      onRetrySetup={handleRetrySetup}
                      onDeleteSetup={handleDeleteSetup}
                    />
                  ) : null}
                </div>
              }
            />
          </MobileSettingsFoldContext.Provider>
          {remoteMachinesAvailable ? (
            <Drawer open={mobileMachinePickerOpen} onOpenChange={setMobileMachinePickerOpen}>
              <DrawerContent xstyle={styles.machineSheet}>
                <DrawerTitle {...stylex.props(styles.sheetTitle)}>
                  {t('settings.tabs.machines', 'Machines')}
                </DrawerTitle>
                <DrawerDescription {...stylex.props(styles.srOnly)}>
                  {t('settings.agent.machineTabs.selectPromptAgent', 'Select a machine.')}
                </DrawerDescription>
                <div {...stylex.props(styles.sheetBody)}>
                  <div {...stylex.props(surface.card)}>
                    {allItems.map((item, index) => {
                      const selected = item.machine.id === resolvedSelectedMachine?.id;
                      const itemIsLocal = item.machine.id === localMachineId;
                      return (
                        <button
                          key={item.machine.id}
                          type="button"
                          {...stylex.props(styles.pickerRow, index > 0 && surface.lineRuled)}
                          onClick={() => {
                            onSelectedMachineChange(item.machine.id);
                            setMobileMachinePickerOpen(false);
                          }}
                        >
                          {item.cloudDisplay ? (
                            <CloudMachineStatusIndicator
                              displayState={item.cloudDisplay.displayState}
                              size="sm"
                            />
                          ) : (
                            <span
                              aria-hidden
                              {...stylex.props(styles.dot, item.isOnline && styles.dotOnline)}
                            />
                          )}
                          <span {...stylex.props(styles.pickerText)}>
                            <span {...stylex.props(styles.pickerName)}>
                              {item.machine.name || item.machine.id}
                              {item.cloudDisplay ? (
                                <>
                                  {' '}
                                  <CloudMachineSpecBadge shape={item.cloudDisplay.shape} />
                                </>
                              ) : null}
                            </span>
                            <span {...stylex.props(styles.pickerMeta)}>
                              {item.cloudDisplay
                                ? formatCloudMachineDisplayStateShortLabel(
                                    item.cloudDisplay.displayState,
                                    t
                                  )
                                : item.isOnline
                                  ? t('workspace.machines.online', 'Online')
                                  : t('workspace.machines.offline', 'Offline')}
                              {itemIsLocal
                                ? ` · ${t('workspace.machines.thisDevice', 'This machine')}`
                                : ''}
                              {!item.sharedWithTeam
                                ? ` · ${t('workspace.machines.private', 'Private')}`
                                : ''}
                            </span>
                          </span>
                          <span {...stylex.props(styles.pickerCheck)}>
                            {selected ? <Check {...stylex.props(styles.icon16)} /> : null}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </DrawerContent>
            </Drawer>
          ) : null}
          {dialog}
        </div>
      );
    }

    if (resolvedSelectedMachine) {
      return (
        <div {...stylex.props(styles.column, styles.fill)}>
          <div {...stylex.props(styles.column, styles.clip)}>
            <MachineDetailPane
              {...restoreIdentityProps}
              {...cloudMachineDetailProps}
              key={resolvedSelectedMachine.id}
              mode="devices"
              readOnly={!isOwn}
              showReadOnlyBadge={selectedShowReadOnlyBadge}
              machine={resolvedSelectedMachine}
              configs={configsForMachine}
              setups={setupsForMachine}
              isOwn={isOwn}
              isLocal={isLocal}
              ownerName={ownerName}
              sharedWithTeam={sharedWithTeam}
              canDelete={isOwn && selectedCanDelete}
              onRename={actions.renameMachine}
              onDelete={actions.deleteMachine}
              onSharedWithTeamChange={
                isOwn && teamSharingAvailable ? actions.setSharedWithTeam : undefined
              }
              onAddConfig={() => openCreateDialog(resolvedSelectedMachine)}
              onEditConfig={(config) => openEditDialog(resolvedSelectedMachine, config)}
              onDeleteConfig={handleDeleteConfig}
              onRefreshConfig={handleRefreshConfig}
              onRetrySetup={handleRetrySetup}
              onDeleteSetup={handleDeleteSetup}
              onPing={isOwn ? pingMachine : undefined}
              daemonUpdate={isOwn ? selectedDaemonUpdate : undefined}
              daemonUpdateStatus={isOwn ? selectedManagedUpdate : undefined}
              onRestartDaemon={isOwn && selectedCanRemoteRestart ? restartMachine : undefined}
              onUpgradeDaemon={isOwn && selectedDaemonUpdate ? upgradeMachine : undefined}
              monitorSnapshot={machineMonitor.snapshot}
              monitorState={machineMonitor.state}
              monitorSessionMetas={monitorSessionMetas}
              onOpenMonitorSession={openMonitorSession}
              onTerminateMonitorSession={
                isOwn
                  ? (monitoredSession) =>
                      terminateMonitorSession(resolvedSelectedMachine, monitoredSession)
                  : undefined
              }
              footer={
                <MachineConnectedResources
                  machineId={resolvedSelectedMachine.id}
                  configs={configsForMachine}
                  preloadedProjects={
                    connectedProjectsByMachineId.get(resolvedSelectedMachine.id) ?? []
                  }
                  projectsLoading={visibleLocalProjectsLoading}
                  readOnly={!selectedCanManageResources}
                  onManageAgents={() => openAgentsForMachine(resolvedSelectedMachine.id)}
                />
              }
            />
          </div>
          {dialog}
        </div>
      );
    }
    return (
      <div {...stylex.props(styles.column, styles.fill, styles.mobileList)}>
        {machinePairing && machinePairing.unavailableReason === null ? (
          <div {...stylex.props(styles.mobileAddMachine)}>
            <AddMachineButton
              variant="secondary"
              unavailableReason={null}
              onClick={() => machinePairing.open()}
            />
          </div>
        ) : null}
        <div {...stylex.props(styles.mobileListBody)}>
          <div {...stylex.props(styles.grow)}>
            <MachineTabList
              variant="detailed"
              items={filteredModeItems}
              selectedMachineId={null}
              onSelect={(machineId) => onSelectedMachineChange(machineId)}
              filter={effectiveFilter}
              onFilterChange={setFilter}
              totalBeforeFilter={modeTotalBeforeFilter}
              showFilter
              showOwner
              ownerByUserId={machineOwnerMap}
              emptyLabel={mode === 'machines' ? emptyMachinesLabel : undefined}
            />
          </div>
          <OwnPrivateMachines
            items={ownPrivateItems}
            expanded={ownPrivateExpanded}
            onExpandedChange={setOwnPrivateExpanded}
            onOpen={openPrivateMachine}
          />
        </div>
      </div>
    );
  }

  // Desktop Agents keeps the compact pill selector. Desktop Machines uses one
  // full-width accordion list so the summary and detail share the same reading
  // order and only the expanded machine mounts monitoring UI.
  const title =
    mode === 'machines'
      ? t('settings.tabs.machines', 'Machines')
      : t('settings.tabs.aiProviders', 'AI Providers');
  const subtitle =
    mode === 'machines'
      ? t(
          'settings.categories.machines.description',
          'View workspace machines and manage the machines you own'
        )
      : t(
          'settings.categories.agents.description',
          'Manage the AI agents available in this workspace'
        );

  const batchUpdateButton =
    mode === 'machines' &&
    legacyQueriesEnabled &&
    remoteMachinesAvailable &&
    latestByChannel &&
    batchUpdateMachines.length > 0 ? (
      <Button
        size="small"
        variant="secondary"
        data-testid="machine-batch-update-open"
        onClick={() => setBatchUpdateOpen(true)}
      >
        {t('settings.machines.batchUpdate.open', 'Update all my machines')}
      </Button>
    ) : null;
  const batchUpdateDialog = batchUpdateButton ? (
    <MachineBatchUpdateDialog
      open={batchUpdateOpen}
      onOpenChange={setBatchUpdateOpen}
      machines={batchUpdateMachines}
      latestByChannel={latestByChannel}
      probe={probeBatchMachine}
      requestUpgrade={requestBatchUpgrade}
    />
  ) : null;
  const addMachineButton =
    machinePairing && !resolvedSelectedMachine ? (
      <AddMachineButton
        unavailableReason={machinePairing.unavailableReason}
        onClick={() => machinePairing.open()}
      />
    ) : null;
  // In the pane the header names the page; batch update sits beside the title.
  const header = inSettingsPane ? (
    <SettingsPageActions>
      {!resolvedSelectedMachine ? batchUpdateButton : null}
      {!resolvedSelectedMachine && mode === 'machines' ? <CloudMachineCreateButton /> : null}
      {addMachineButton}
      {batchUpdateDialog}
    </SettingsPageActions>
  ) : (
    <div {...stylex.props(styles.heading)}>
      <div {...stylex.props(styles.headingLine)}>
        <h2 {...stylex.props(surface.pageTitle)}>{title}</h2>
        {!resolvedSelectedMachine ? batchUpdateButton : null}
        {!resolvedSelectedMachine && mode === 'machines' ? <CloudMachineCreateButton /> : null}
        {addMachineButton}
        {batchUpdateDialog}
      </div>
      <p {...stylex.props(styles.headingSubtitle)}>{subtitle}</p>
    </div>
  );

  const renderFleetRow = (item: MachineTabItem) => {
    const meta = getAccordionMeta(item);
    return (
      <WorkspaceMachineFleetRow
        key={item.machine.id}
        meta={meta}
        isOwn={item.isOwn}
        hasUpdate={item.isOwn && item.isOnline && updateMachineIds.has(item.machine.id)}
        pingLatencyMs={pingLatencyByMachineId[item.machine.id] ?? null}
        pinging={pingingMachineIds.has(item.machine.id)}
        onPing={
          item.isOwn &&
          item.isOnline &&
          (!cloudMachinesById.has(item.machine.id) || realOnlineMachineIds.has(item.machine.id))
            ? () => void handleInlinePing(item.machine.id)
            : undefined
        }
        onOpen={() => selectDesktopMachine(item.machine.id)}
      />
    );
  };

  if (mode !== 'agents') {
    if (!remoteMachinesAvailable) {
      return (
        <div {...stylex.props(inSettingsPane && surface.container, styles.page)}>
          {header}
          {resolvedSelectedMachine ? (
            <MachineDetailPane
              {...restoreIdentityProps}
              {...cloudMachineDetailProps}
              key={resolvedSelectedMachine.id}
              mode="devices"
              showReadOnlyBadge={selectedShowReadOnlyBadge}
              machine={resolvedSelectedMachine}
              configs={configsForMachine}
              setups={setupsForMachine}
              isOwn={isOwn}
              isLocal={isLocal}
              ownerName={ownerName}
              sharedWithTeam={sharedWithTeam}
              canDelete={isOwn && selectedCanDelete}
              onRename={actions.renameMachine}
              onDelete={actions.deleteMachine}
              onSharedWithTeamChange={
                isOwn && teamSharingAvailable ? actions.setSharedWithTeam : undefined
              }
              onAddConfig={() => openCreateDialog(resolvedSelectedMachine)}
              onEditConfig={(config) => openEditDialog(resolvedSelectedMachine, config)}
              onDeleteConfig={handleDeleteConfig}
              onRefreshConfig={handleRefreshConfig}
              onRetrySetup={handleRetrySetup}
              onDeleteSetup={handleDeleteSetup}
              onPing={isOwn ? pingMachine : undefined}
              daemonUpdate={isOwn ? selectedDaemonUpdate : undefined}
              daemonUpdateStatus={isOwn ? selectedManagedUpdate : undefined}
              onRestartDaemon={isOwn && selectedCanRemoteRestart ? restartMachine : undefined}
              onUpgradeDaemon={isOwn && selectedDaemonUpdate ? upgradeMachine : undefined}
              canRevokeCredentials={isOwn && (credentialState?.revocableCount ?? 0) > 0}
              onRevokeCredentials={isOwn ? revokeMachineCredentials : undefined}
              monitorSnapshot={machineMonitor.snapshot}
              monitorState={machineMonitor.state}
              monitorSessionMetas={monitorSessionMetas}
              onOpenMonitorSession={openMonitorSession}
              onTerminateMonitorSession={(monitoredSession) =>
                terminateMonitorSession(resolvedSelectedMachine, monitoredSession)
              }
              footer={
                <MachineConnectedResources
                  machineId={resolvedSelectedMachine.id}
                  configs={configsForMachine}
                  preloadedProjects={
                    connectedProjectsByMachineId.get(resolvedSelectedMachine.id) ?? []
                  }
                  projectsLoading={visibleLocalProjectsLoading}
                  onManageAgents={() => openAgentsForMachine(resolvedSelectedMachine.id)}
                />
              }
            />
          ) : null}
          {dialog}
        </div>
      );
    }

    if (resolvedSelectedMachine) {
      return (
        <div {...stylex.props(inSettingsPane && surface.container, styles.page)}>
          {header}
          <MachineDetailPane
            {...restoreIdentityProps}
            {...cloudMachineDetailProps}
            key={resolvedSelectedMachine.id}
            mode="devices"
            readOnly={!isOwn}
            showReadOnlyBadge={selectedShowReadOnlyBadge}
            machine={resolvedSelectedMachine}
            configs={configsForMachine}
            setups={setupsForMachine}
            isOwn={isOwn}
            isLocal={isLocal}
            ownerName={ownerName}
            sharedWithTeam={sharedWithTeam}
            canDelete={isOwn && selectedCanDelete}
            onRename={actions.renameMachine}
            onDelete={actions.deleteMachine}
            onSharedWithTeamChange={
              isOwn && teamSharingAvailable ? actions.setSharedWithTeam : undefined
            }
            onAddConfig={() => openCreateDialog(resolvedSelectedMachine)}
            onEditConfig={(config) => openEditDialog(resolvedSelectedMachine, config)}
            onDeleteConfig={handleDeleteConfig}
            onRefreshConfig={handleRefreshConfig}
            onRetrySetup={handleRetrySetup}
            onDeleteSetup={handleDeleteSetup}
            onPing={isOwn ? pingMachine : undefined}
            initialPingLatencyMs={pingLatencyByMachineId[resolvedSelectedMachine.id] ?? null}
            onPingLatencyChange={(machineId, latencyMs) =>
              setPingLatencyByMachineId((prev) => ({ ...prev, [machineId]: latencyMs }))
            }
            daemonUpdate={isOwn ? selectedDaemonUpdate : undefined}
            daemonUpdateStatus={isOwn ? selectedManagedUpdate : undefined}
            onRestartDaemon={isOwn && selectedCanRemoteRestart ? restartMachine : undefined}
            onUpgradeDaemon={isOwn && selectedDaemonUpdate ? upgradeMachine : undefined}
            canRevokeCredentials={isOwn && (credentialState?.revocableCount ?? 0) > 0}
            onRevokeCredentials={isOwn ? revokeMachineCredentials : undefined}
            monitorSnapshot={machineMonitor.snapshot}
            monitorState={machineMonitor.state}
            monitorSessionMetas={monitorSessionMetas}
            onOpenMonitorSession={openMonitorSession}
            onTerminateMonitorSession={
              isOwn
                ? (monitoredSession) =>
                    terminateMonitorSession(resolvedSelectedMachine, monitoredSession)
                : undefined
            }
            onBack={() => selectDesktopMachine(null)}
            accessContent={
              <MachineConnectedResources
                machineId={resolvedSelectedMachine.id}
                configs={configsForMachine}
                preloadedProjects={
                  connectedProjectsByMachineId.get(resolvedSelectedMachine.id) ?? []
                }
                projectsLoading={visibleLocalProjectsLoading}
                readOnly={!selectedCanManageResources}
                flush
                onManageAgents={() => openAgentsForMachine(resolvedSelectedMachine.id)}
              />
            }
          />
          {dialog}
        </div>
      );
    }

    const fleetHasFilter =
      fleetPreset !== 'all' || fleetQuery.trim().length > 0 || ownerFilterUserId !== null;
    const ownerFilterName = ownerFilterUserId
      ? (machineOwnerMap.get(ownerFilterUserId)?.name ?? ownerFilterUserId)
      : null;
    const fleetEmpty = filteredFleetShared.length === 0 && filteredFleetPrivate.length === 0;

    return (
      <div {...stylex.props(inSettingsPane && surface.container, styles.page)}>
        {header}

        <div {...stylex.props(styles.fleetToolbar)}>
          <div {...stylex.props(styles.fleetSearchWrap)}>
            <Input
              size="small"
              leading={<Search aria-hidden {...stylex.props(styles.fleetSearchIcon)} />}
              value={fleetQuery}
              onChange={(event) => setFleetQuery(event.target.value)}
              placeholder={t('settings.machines.searchPlaceholder', 'Search name, owner, or OS…')}
              aria-label={t('settings.machines.searchPlaceholder', 'Search name, owner, or OS…')}
            />
          </div>
          <div
            role="group"
            aria-label={t('settings.agent.machineTabs.filter.label', 'Filter machines')}
            {...stylex.props(styles.fleetFilterTray)}
          >
            {(
              [
                ['all', t('common.all', 'All')],
                ['online', t('settings.agent.machineTabs.filter.online', 'Online')],
                ['mine', t('settings.agent.machineTabs.filter.mine', 'My machines')],
              ] as const
            ).map(([presetId, label]) => (
              <button
                key={presetId}
                type="button"
                aria-pressed={fleetPreset === presetId}
                onClick={() => setFleetPreset(presetId)}
                {...stylex.props(
                  styles.fleetFilterPill,
                  fleetPreset === presetId && styles.fleetFilterPillActive
                )}
              >
                <span>{label}</span>
              </button>
            ))}
          </div>
          {ownerFilterUserId ? (
            <Button
              type="button"
              variant="secondary"
              size="small"
              onClick={() => onOwnerFilterClear?.()}
            >
              {t('settings.machines.ownerFilter', 'Owner: {{name}}', {
                name: ownerFilterName,
              })}
              <X aria-hidden {...stylex.props(styles.fleetSearchIcon)} />
            </Button>
          ) : null}
        </div>

        {fleetEmpty ? (
          <SettingsEmptyList
            action={
              fleetHasFilter ? (
                <Button
                  variant="secondary"
                  size="small"
                  onClick={() => {
                    setFleetPreset('all');
                    setFleetQuery('');
                    onOwnerFilterClear?.();
                  }}
                >
                  {t('settings.agent.machineTabs.filter.reset', 'Clear filter')}
                </Button>
              ) : undefined
            }
          >
            {allFleetItems.length === 0
              ? emptyMachinesLabel
              : t('settings.agent.machineTabs.filter.noMatch', 'No machines match these filters.')}
          </SettingsEmptyList>
        ) : (
          <div {...stylex.props(styles.stack)}>
            {filteredFleetShared.length > 0 ? (
              <CompactSection
                title={
                  separatesPrivateMachines
                    ? t('settings.machines.workspaceMachines', 'Workspace machines')
                    : inSettingsPane
                      ? undefined
                      : t('settings.tabs.machines', 'Machines')
                }
                boxed
              >
                <WorkspaceMachineFleetHeader />
                {filteredFleetShared.map(renderFleetRow)}
              </CompactSection>
            ) : null}

            {filteredFleetPrivate.length > 0 ? (
              <CompactSection
                title={t('settings.machines.yourPrivateMachines', 'Your private machines')}
                description={t(
                  'settings.machines.privateMachinesHint',
                  'These machines are not available to other workspace members. Select one here to manage sharing.'
                )}
                boxed
              >
                <WorkspaceMachineFleetHeader />
                {filteredFleetPrivate.map(renderFleetRow)}
              </CompactSection>
            ) : null}
          </div>
        )}
        {dialog}
      </div>
    );
  }

  // In the pane the header carries adding a provider; the machines are tabs
  // under the title, shown only when there is more than one to choose, so the
  // list under them is the chosen machine's providers and nothing else.
  const machineTabs =
    machinePills.length > 1 && resolvedSelectedMachine ? (
      <SettingsLineTabs
        ruled
        label={t('settings.agent.machineTabs.machine', 'Machine')}
        current={resolvedSelectedMachine.id as string}
        onChange={(id) => onSelectedMachineChange(id as MachineId)}
        overflow={{
          label: (count) => t('settings.agent.machineTabs.more', '{{count}} more', { count }),
          searchPlaceholder: t('settings.agent.machineTabs.search', 'Search machines'),
        }}
        tabs={machinePills.map((pill) => ({
          id: pill.id,
          label: pill.label,
          leading: pill.cloudDisplay ? (
            <CloudMachineStatusIndicator displayState={pill.cloudDisplay.displayState} size="sm" />
          ) : (
            <span
              aria-hidden="true"
              {...stylex.props(styles.machineDot, pill.online && styles.machineDotOnline)}
            />
          ),
        }))}
      />
    ) : null;

  const selectedHasSorbet =
    configsForMachine.some(
      (config) => config.cliType === 'builtin' && config.agentType === 'sorbet'
    ) ||
    setupsForMachine.some(
      (setup) => setup.config.cliType === 'builtin' && setup.config.agentType === 'sorbet'
    );
  const canOfferLodyAgentSetup = Boolean(
    lodyAgentEnabled &&
    resolvedSelectedMachine &&
    machineSupportsProviderSetupProtocol(resolvedSelectedMachine) &&
    selectedCanManageResources &&
    !selectedHasSorbet &&
    !providerUnavailableReason &&
    !selectedIsCloudProvisioning
  );

  return (
    <div {...stylex.props(inSettingsPane && surface.container, styles.page)}>
      {header}

      {inSettingsPane ? (
        <SettingsPageActions>
          {resolvedSelectedMachine && canOfferLodyAgentSetup ? (
            <Button
              variant="ghost"
              size="small"
              onClick={() => openSettings('lody-agent', { machineId: resolvedSelectedMachine.id })}
              data-testid="agent-provider-setup-lody-agent"
              data-machine-id={resolvedSelectedMachine.id}
            >
              <AgentIcon
                cliType="builtin"
                agentType="sorbet"
                className={stylex.props(styles.icon14).className}
              />
              {t('chat.cliHint.setupLodyAgent', 'Set up Lody Agent')}
            </Button>
          ) : null}
          {resolvedSelectedMachine ? (
            <Button
              variant="secondary"
              size="small"
              onClick={() => openCreateDialog(resolvedSelectedMachine)}
              data-testid="agent-provider-add"
              data-machine-id={resolvedSelectedMachine.id}
              disabled={!!providerUnavailableReason || selectedIsCloudProvisioning}
              title={
                selectedIsCloudProvisioning
                  ? formatCloudMachineProvisionStage(selectedCloudMachine?.provisionStage, t)
                  : providerUnavailableReason
              }
            >
              <Plus {...stylex.props(styles.addGlyph)} />
              {t('settings.agent.provider.addProvider', 'Add provider')}
            </Button>
          ) : null}
        </SettingsPageActions>
      ) : (
        <MachinePills
          pills={machinePills}
          selectedId={resolvedSelectedMachine?.id ?? null}
          onSelect={(id) => onSelectedMachineChange(id as MachineId)}
        />
      )}
      {inSettingsPane ? machineTabs : null}

      {cloudAgentStatusNotice}

      {resolvedSelectedMachine && !selectedIsCloudProvisioning ? (
        <MachineProvidersSection
          key={resolvedSelectedMachine.id}
          bare={inSettingsPane}
          onAddProvider={
            inSettingsPane
              ? (initialForm) => openCreateDialog(resolvedSelectedMachine, initialForm)
              : undefined
          }
          onSetupLodyAgent={
            canOfferLodyAgentSetup
              ? () => openSettings('lody-agent', { machineId: resolvedSelectedMachine.id })
              : undefined
          }
          flush
          machine={resolvedSelectedMachine}
          ownerName={ownerName}
          configs={configsForMachine}
          setups={setupsForMachine}
          onAddConfig={() => openCreateDialog(resolvedSelectedMachine)}
          onEditConfig={(config) => openEditDialog(resolvedSelectedMachine, config)}
          onDeleteConfig={handleDeleteConfig}
          onRefreshConfig={handleRefreshConfig}
          onRetrySetup={handleRetrySetup}
          onDeleteSetup={handleDeleteSetup}
        />
      ) : (
        <div {...stylex.props(styles.selectPrompt)}>
          {t('settings.agent.machineTabs.selectPromptAgent', 'Select a machine.')}
        </div>
      )}
      {dialog}
    </div>
  );
}

function OwnPrivateMachines({
  items,
  expanded,
  onExpandedChange,
  onOpen,
}: {
  items: ReturnType<typeof buildMachineTabItems>['items'];
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  onOpen: (machineId: MachineId) => void;
}) {
  const { t } = useTranslation();
  if (items.length === 0) return null;

  return (
    <div {...stylex.props(surface.card)}>
      <button
        type="button"
        {...stylex.props(styles.disclosure, surface.pressableLine)}
        aria-expanded={expanded}
        onClick={() => onExpandedChange(!expanded)}
      >
        {expanded ? (
          <ChevronDown {...stylex.props(styles.icon14, styles.hint)} />
        ) : (
          <ChevronRight {...stylex.props(styles.icon14, styles.hint)} />
        )}
        <span {...stylex.props(styles.disclosureLabel)}>
          {t('settings.machines.yourPrivateMachines', 'Your private machines')}
        </span>
        <span {...stylex.props(styles.count)}>{items.length}</span>
      </button>
      <p {...stylex.props(styles.privateCardHint)}>
        {t(
          'settings.machines.privateMachinesHint',
          'These machines are not available to other workspace members. Select one here to manage sharing.'
        )}
      </p>
      {expanded
        ? items.map((item) => (
            <button
              key={item.machine.id}
              type="button"
              {...stylex.props(styles.privateRow, surface.pressableLine, surface.lineRuled)}
              onClick={() => onOpen(item.machine.id)}
            >
              <span {...stylex.props(styles.truncate)}>{item.machine.name || item.machine.id}</span>
              <span {...stylex.props(styles.manage)}>
                {t('settings.machines.manage', 'Manage')}
              </span>
            </button>
          ))
        : null}
    </div>
  );
}
