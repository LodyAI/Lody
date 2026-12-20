import type { TFunction } from 'i18next';
import type {
  CloudMachineLifecycleState,
  CloudMachinePowerState,
  CloudMachineProvisionStage,
  CloudMachineRedemptionErrorCode,
  CloudMachineShape,
  CloudMachineSummary,
  CloudMachineWorkspaceAccess,
} from '@lody/cloud-api';
import {
  isConvexError,
  isConvexUnauthenticatedError,
  machineSupportsScheduledMessagesProtocol,
  machineSupportsSchedulesProtocol,
  type LodyMachinePresenceResources,
  type MachineId,
  type MachineViewMeta,
} from '@lody/shared';

type ScheduleCapabilityCarrier = Parameters<typeof machineSupportsSchedulesProtocol>[0];

export type CloudMachineDisplayState =
  | 'provisioning'
  | 'awake'
  | 'asleep'
  | 'waking'
  | 'updating_spec'
  | 'stopping'
  | 'error';

export type CloudMachineDisplayInfo = {
  shape: CloudMachineShape;
  region: string;
  displayState: CloudMachineDisplayState;
  provisionStage: CloudMachineProvisionStage | null;
};

export type CloudMachineShapeOption = {
  shape: CloudMachineShape;
  vcpu: number;
  memoryGb: number;
};

export const CLOUD_MACHINE_SHAPE_OPTIONS: readonly CloudMachineShapeOption[] = [
  { shape: 'm-4', vcpu: 4, memoryGb: 8 },
  { shape: 'm-8', vcpu: 8, memoryGb: 16 },
  { shape: 'b-16', vcpu: 16, memoryGb: 32 },
] as const;

export function formatCloudMachineShapeLabel(shape: CloudMachineShape, t: TFunction): string {
  switch (shape) {
    case 'm-4':
      return t('cloudMachines.shapes.m4', '4 vCPU · 8 GB');
    case 'm-8':
      return t('cloudMachines.shapes.m8', '8 vCPU · 16 GB');
    case 'b-16':
      return t('cloudMachines.shapes.b16', '16 vCPU · 32 GB');
  }
}

export function formatCloudMachineShapeCompactLabel(
  shape: CloudMachineShape,
  t: TFunction
): string {
  switch (shape) {
    case 'm-4':
      return t('cloudMachines.shapesCompact.m4', '4C · 8G');
    case 'm-8':
      return t('cloudMachines.shapesCompact.m8', '8C · 16G');
    case 'b-16':
      return t('cloudMachines.shapesCompact.b16', '16C · 32G');
  }
}

export function resolveCloudMachineDisplayState(args: {
  cloudMachine: Pick<CloudMachineSummary, 'lifecycleState' | 'powerState'>;
  isRealOnline: boolean;
  isWaking: boolean;
}): CloudMachineDisplayState {
  const { cloudMachine, isRealOnline, isWaking } = args;
  if (cloudMachine.lifecycleState === 'error') {
    return 'error';
  }
  if (cloudMachine.lifecycleState === 'provisioning') {
    return 'provisioning';
  }
  if (cloudMachine.lifecycleState === 'updating_spec') {
    return 'updating_spec';
  }
  if (isWaking || cloudMachine.powerState === 'waking') {
    // A wake record can outlive the wake (the backend may stop waiting before the
    // provider reports awake). A live daemon heartbeat proves the wake finished.
    return isRealOnline ? 'awake' : 'waking';
  }
  if (cloudMachine.powerState === 'stopping') {
    return 'stopping';
  }
  if (cloudMachine.powerState === 'asleep') {
    return 'asleep';
  }
  if (isRealOnline) {
    return 'awake';
  }
  return 'asleep';
}

export function buildCloudMachineDisplayInfo(args: {
  cloudMachine: Pick<
    CloudMachineSummary,
    'lifecycleState' | 'powerState' | 'shape' | 'region' | 'provisionStage'
  >;
  isRealOnline: boolean;
  isWaking: boolean;
}): CloudMachineDisplayInfo {
  return {
    shape: args.cloudMachine.shape,
    region: args.cloudMachine.region,
    displayState: resolveCloudMachineDisplayState(args),
    provisionStage: args.cloudMachine.provisionStage ?? null,
  };
}

export function formatCloudMachineProvisionStage(
  stage: CloudMachineProvisionStage | null | undefined,
  t: TFunction
): string {
  switch (stage) {
    case 'creating_volume':
      return t('cloudMachines.provisionStage.creatingVolume', 'Creating storage volume…');
    case 'creating_machine':
      return t('cloudMachines.provisionStage.creatingMachine', 'Provisioning compute instance…');
    case 'booting_daemon':
      return t('cloudMachines.provisionStage.bootingDaemon', 'Starting Lody daemon…');
    case 'waiting_for_online':
      return t(
        'cloudMachines.provisionStage.waitingForOnline',
        'Waiting for machine to come online…'
      );
    default:
      return t('cloudMachines.provisionStage.preparing', 'Preparing cloud machine…');
  }
}

export function formatCloudMachineDisplayStateLabel(
  state: CloudMachineDisplayState | CloudMachinePowerState | string,
  t: TFunction
): string {
  switch (state) {
    case 'provisioning':
      return t('cloudMachines.powerState.provisioning', 'Creating…');
    case 'awake':
      return t('cloudMachines.powerState.awake', 'Awake');
    case 'waking':
      return t('cloudMachines.powerState.waking', 'Waking…');
    case 'updating_spec':
      return t('cloudMachines.powerState.updatingSpec', 'Updating compute size…');
    case 'stopping':
      return t('cloudMachines.powerState.stopping', 'Stopping…');
    case 'asleep':
      return t('cloudMachines.powerState.asleep', 'Sleeping · auto-wakes on use');
    case 'error':
      return t('cloudMachines.powerState.error', 'Error');
    default:
      return t('cloudMachines.powerState.unknown', 'Unknown');
  }
}

export function formatCloudMachineDisplayStateShortLabel(
  state: CloudMachineDisplayState,
  t: TFunction
): string {
  switch (state) {
    case 'provisioning':
      return t('cloudMachines.powerState.provisioning', 'Creating…');
    case 'awake':
      return t('cloudMachines.powerStateShort.awake', 'Running');
    case 'asleep':
      return t('cloudMachines.powerStateShort.asleep', 'Sleeping · auto-wakes');
    case 'waking':
      return t('cloudMachines.powerState.waking', 'Waking…');
    case 'updating_spec':
      return t('cloudMachines.powerStateShort.updatingSpec', 'Updating size…');
    case 'stopping':
      return t('cloudMachines.powerState.stopping', 'Stopping…');
    case 'error':
      return t('cloudMachines.powerState.error', 'Error');
  }
}

export function isReadyCloudMachineLifecycle(
  lifecycleState: CloudMachineLifecycleState | string | null | undefined
): boolean {
  return lifecycleState === 'ready' || lifecycleState === 'updating_spec';
}

export function isProvisioningCloudMachineLifecycle(
  lifecycleState: CloudMachineLifecycleState | string | null | undefined
): boolean {
  return lifecycleState === 'provisioning';
}

export function isErrorCloudMachineLifecycle(
  lifecycleState: CloudMachineLifecycleState | string | null | undefined
): boolean {
  return lifecycleState === 'error';
}

export type WorkspaceCloudMachineSelection = {
  ready: CloudMachineSummary[];
  provisioning: CloudMachineSummary[];
  failed: CloudMachineSummary[];
  primaryReady: CloudMachineSummary | null;
  primaryProvisioning: CloudMachineSummary | null;
  primaryFailed: CloudMachineSummary | null;
};

function compareCloudMachineRecency(a: CloudMachineSummary, b: CloudMachineSummary): number {
  if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
  if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
  return a.id.localeCompare(b.id);
}

export function selectWorkspaceCloudMachines(
  machines: readonly CloudMachineSummary[]
): WorkspaceCloudMachineSelection {
  const ready: CloudMachineSummary[] = [];
  const provisioning: CloudMachineSummary[] = [];
  const failed: CloudMachineSummary[] = [];
  for (const machine of machines) {
    if (isReadyCloudMachineLifecycle(machine.lifecycleState)) {
      ready.push(machine);
    } else if (isProvisioningCloudMachineLifecycle(machine.lifecycleState)) {
      provisioning.push(machine);
    } else if (isErrorCloudMachineLifecycle(machine.lifecycleState)) {
      failed.push(machine);
    }
  }
  ready.sort(compareCloudMachineRecency);
  provisioning.sort(compareCloudMachineRecency);
  failed.sort(compareCloudMachineRecency);
  return {
    ready,
    provisioning,
    failed,
    primaryReady: ready[0] ?? null,
    primaryProvisioning: provisioning[0] ?? null,
    primaryFailed: failed[0] ?? null,
  };
}

export type CloudMachineQuotaCounts = {
  readyCount: number;
  provisioningCount: number;
  activeCount: number;
  maxMachines: number;
  hasQuotaAvailable: boolean;
};

export function resolveCloudMachineQuotaCounts(
  access: Pick<
    CloudMachineWorkspaceAccess,
    'activeMachineCount' | 'maxMachines' | 'readyMachineCount' | 'provisioningMachineCount'
  >,
  machines: readonly CloudMachineSummary[]
): CloudMachineQuotaCounts {
  const selected = selectWorkspaceCloudMachines(machines);
  const provisioningCount = access.provisioningMachineCount ?? selected.provisioning.length;
  const readyCount =
    access.readyMachineCount ??
    (machines.length > 0
      ? selected.ready.length
      : Math.max(0, access.activeMachineCount - provisioningCount));
  const activeCount = Math.max(access.activeMachineCount, readyCount + provisioningCount);
  const maxMachines = access.maxMachines;
  return {
    readyCount,
    provisioningCount,
    activeCount,
    maxMachines,
    hasQuotaAvailable: activeCount < maxMachines,
  };
}

export type CloudMachineProvisionTrackerState = {
  workspaceId: string | null;
  initialized: boolean;
  lifecycleById: Map<string, CloudMachineLifecycleState>;
};

export type CloudMachineProvisionTransition = {
  kind: 'ready' | 'error';
  machine: CloudMachineSummary;
};

export function createCloudMachineProvisionTrackerState(): CloudMachineProvisionTrackerState {
  return {
    workspaceId: null,
    initialized: false,
    lifecycleById: new Map(),
  };
}

export function detectCloudMachineProvisionTransitions(args: {
  tracker: CloudMachineProvisionTrackerState;
  workspaceId: string | null | undefined;
  machines: readonly CloudMachineSummary[] | undefined;
}): CloudMachineProvisionTransition[] {
  const { tracker, workspaceId, machines } = args;
  if (!workspaceId || machines === undefined) {
    return [];
  }
  if (tracker.workspaceId !== null && tracker.workspaceId !== workspaceId) {
    tracker.workspaceId = workspaceId;
    tracker.initialized = false;
    tracker.lifecycleById.clear();
  }
  if (!tracker.initialized) {
    tracker.workspaceId = workspaceId;
    tracker.initialized = true;
    tracker.lifecycleById.clear();
    for (const machine of machines) {
      tracker.lifecycleById.set(machine.id, machine.lifecycleState);
    }
    return [];
  }
  const transitions: CloudMachineProvisionTransition[] = [];
  const nextMap = new Map<string, CloudMachineLifecycleState>();
  for (const machine of machines) {
    const previous = tracker.lifecycleById.get(machine.id);
    if (previous === 'provisioning') {
      if (isReadyCloudMachineLifecycle(machine.lifecycleState)) {
        transitions.push({ kind: 'ready', machine });
      } else if (isErrorCloudMachineLifecycle(machine.lifecycleState)) {
        transitions.push({ kind: 'error', machine });
      }
    }
    nextMap.set(machine.id, machine.lifecycleState);
  }
  tracker.lifecycleById = nextMap;
  return transitions;
}

export function isCloudMachineWakeable(
  machine: { lifecycleState: CloudMachineLifecycleState | string } | null | undefined
): boolean {
  return machine?.lifecycleState === 'ready';
}

/** Any workspace member may wake a ready cloud machine while it is `asleep` or `stopping`. */
export function canWakeCloudMachineDisplayState(
  displayState: CloudMachineDisplayState,
  lifecycleState?: CloudMachineLifecycleState
): boolean {
  if (lifecycleState !== undefined && lifecycleState !== 'ready') return false;
  return displayState === 'asleep' || displayState === 'stopping';
}

/** Sleep / shut down is allowed only while a ready cloud machine is `awake` or `waking`. */
export function canSleepCloudMachineDisplayState(
  displayState: CloudMachineDisplayState,
  lifecycleState?: CloudMachineLifecycleState
): boolean {
  if (lifecycleState !== undefined && lifecycleState !== 'ready') return false;
  return displayState === 'awake' || displayState === 'waking';
}

/** Sleep / shut down power controls require workspace `owner` or `admin` role (unlike Wake). */
export function canManageCloudMachinePower(workspaceRole: string | null | undefined): boolean {
  return workspaceRole === 'owner' || workspaceRole === 'admin';
}

export function isWorkspaceServicePrincipalForWorkspace(
  ownerUserId: string | null | undefined,
  workspaceId: string | null | undefined
): boolean {
  if (!ownerUserId || !workspaceId) return false;
  return ownerUserId === `svc_ws_${workspaceId}`;
}

export function isHostedCloudMachineTarget(args: {
  machine: { id: string; ownerUserId?: string | null } | null | undefined;
  workspaceId?: string | null;
  cloudMachinesById?: ReadonlyMap<MachineId, CloudMachineSummary> | null;
}): boolean {
  if (!args.machine) return false;
  if (isWorkspaceServicePrincipalForWorkspace(args.machine.ownerUserId, args.workspaceId)) {
    return true;
  }
  return Boolean(args.cloudMachinesById?.has(args.machine.id as MachineId));
}

export function machineSupportsManagedCloudSchedules(
  machine:
    | {
        protocolCapabilities?: {
          managedCloudSchedules?: unknown;
        } | null;
      }
    | null
    | undefined
): boolean {
  const version = machine?.protocolCapabilities?.managedCloudSchedules;
  return typeof version === 'number' && Number.isFinite(version) && version >= 1;
}

export function canMachineRunSchedules(args: {
  machine:
    | (NonNullable<ScheduleCapabilityCarrier> & { id: string; ownerUserId?: string | null })
    | null
    | undefined;
  workspaceId?: string | null;
  cloudMachinesById?: ReadonlyMap<MachineId, CloudMachineSummary> | null;
}): boolean {
  if (!args.machine || !machineSupportsSchedulesProtocol(args.machine)) {
    return false;
  }
  if (
    isHostedCloudMachineTarget({
      machine: args.machine,
      workspaceId: args.workspaceId,
      cloudMachinesById: args.cloudMachinesById,
    })
  ) {
    return machineSupportsManagedCloudSchedules(args.machine);
  }
  return true;
}

export function canMachineRunScheduledMessages(args: {
  machine:
    | (NonNullable<ScheduleCapabilityCarrier> & { id: string; ownerUserId?: string | null })
    | null
    | undefined;
  workspaceId?: string | null;
  cloudMachinesById?: ReadonlyMap<MachineId, CloudMachineSummary> | null;
}): boolean {
  if (!args.machine || !machineSupportsScheduledMessagesProtocol(args.machine)) {
    return false;
  }
  if (
    isHostedCloudMachineTarget({
      machine: args.machine,
      workspaceId: args.workspaceId,
      cloudMachinesById: args.cloudMachinesById,
    })
  ) {
    return machineSupportsManagedCloudSchedules(args.machine);
  }
  return true;
}

export function isReadyHostedCloudMachine(
  machine: Pick<CloudMachineSummary, 'lifecycleState'> | null | undefined
): boolean {
  return Boolean(machine && isReadyCloudMachineLifecycle(machine.lifecycleState));
}

export function canUserRunScheduleOnMachine(args: {
  machine: { id: string; ownerUserId?: string } | null | undefined;
  userId: string | null | undefined;
  cloudMachinesById?: ReadonlyMap<MachineId, CloudMachineSummary> | null;
  isE2eeWorkspace?: boolean;
}): boolean {
  const { machine, userId, cloudMachinesById, isE2eeWorkspace = false } = args;
  if (!machine || !userId) return false;
  if (machine.ownerUserId === userId) return true;
  if (isE2eeWorkspace) return false;
  return isReadyHostedCloudMachine(cloudMachinesById?.get(machine.id as MachineId));
}

const MAX_SAFE_LAST_ERROR_LENGTH = 240;

function isUnsafeRawCloudMachineError(value: string): boolean {
  if (value.length > MAX_SAFE_LAST_ERROR_LENGTH) return true;
  if (value.startsWith('[CONVEX ')) return true;
  if (
    (value.startsWith('{') && value.endsWith('}')) ||
    (value.startsWith('[') && value.endsWith(']'))
  ) {
    return true;
  }
  if (/^\s*\{.*"[^"]+"\s*:/.test(value)) return true;
  if (/\n\s+at\s+/.test(value)) return true;
  if (/\bUncaught Error:|\bServer Error\b|\bRequest ID:\b/.test(value)) return true;
  if (
    /\b(?:internal provider|tonbo|sandbox\b[^\n]*\b5\d\d|http\s+5\d\d|status\s+5\d\d|econnrefused|etimedout)\b/i.test(
      value
    )
  ) {
    return true;
  }
  return false;
}

export type DesktopMachineOptionItem = {
  value: MachineId;
  label: string;
  disabled?: boolean;
  isPrivate: boolean;
  resources?: LodyMachinePresenceResources;
  cloud: CloudMachineDisplayInfo | null;
};

export function isPendingCloudMachineReadyForAutoSelect(args: {
  pendingId: MachineId | null;
  machines: ReadonlyMap<MachineId, MachineViewMeta>;
  cloudMachinesById: ReadonlyMap<MachineId, CloudMachineSummary>;
}): boolean {
  const { pendingId, machines, cloudMachinesById } = args;
  if (!pendingId || !machines.has(pendingId)) return false;
  const cloudMachine = cloudMachinesById.get(pendingId);
  return !cloudMachine || isReadyCloudMachineLifecycle(cloudMachine.lifecycleState);
}

export function buildDesktopMachineOptions(args: {
  reachableMachines: ReadonlyMap<MachineId, MachineViewMeta>;
  cloudMachines: readonly CloudMachineSummary[];
  cloudMachinesById: ReadonlyMap<MachineId, CloudMachineSummary>;
  accessByMachineId: ReadonlyMap<MachineId, { sharedWithTeam: boolean }>;
  onlineMachineResources: ReadonlyMap<MachineId, LodyMachinePresenceResources>;
  realOnlineMachineIds: ReadonlySet<MachineId>;
  wakingCloudMachineIds: ReadonlySet<MachineId>;
  showProjectSharing: boolean;
}): DesktopMachineOptionItem[] {
  const {
    reachableMachines,
    cloudMachines,
    cloudMachinesById,
    accessByMachineId,
    onlineMachineResources,
    realOnlineMachineIds,
    wakingCloudMachineIds,
    showProjectSharing,
  } = args;

  const readyOptions: DesktopMachineOptionItem[] = [];
  const seenIds = new Set<MachineId>();

  for (const machine of reachableMachines.values()) {
    const cloudMachine = cloudMachinesById.get(machine.id);
    if (cloudMachine && !isReadyCloudMachineLifecycle(cloudMachine.lifecycleState)) {
      continue;
    }
    seenIds.add(machine.id);
    readyOptions.push({
      value: machine.id,
      label: machine.name,
      isPrivate: showProjectSharing && accessByMachineId.get(machine.id)?.sharedWithTeam === false,
      resources: onlineMachineResources.get(machine.id),
      cloud: cloudMachine
        ? buildCloudMachineDisplayInfo({
            cloudMachine,
            isRealOnline: realOnlineMachineIds.has(machine.id),
            isWaking: wakingCloudMachineIds.has(machine.id),
          })
        : null,
    });
  }

  const provisioningOptions: DesktopMachineOptionItem[] = [];
  for (const cloudMachine of cloudMachines) {
    if (!isProvisioningCloudMachineLifecycle(cloudMachine.lifecycleState)) continue;
    const machineId = cloudMachine.lodyMachineId as MachineId;
    if (seenIds.has(machineId)) continue;
    seenIds.add(machineId);
    provisioningOptions.push({
      value: machineId,
      label: cloudMachine.displayName,
      disabled: true,
      isPrivate: false,
      resources: undefined,
      cloud: buildCloudMachineDisplayInfo({
        cloudMachine,
        isRealOnline: false,
        isWaking: false,
      }),
    });
  }

  return [...readyOptions, ...provisioningOptions];
}

export type MobileProjectMachineItem = {
  id: MachineId;
  name: string;
  online: boolean;
  cloud: CloudMachineDisplayInfo | null;
  disabledReason?: string;
  resources?: LodyMachinePresenceResources;
};

export function buildMobileProjectMachines(args: {
  machines: ReadonlyMap<MachineId, MachineViewMeta>;
  onlineMachineIds: ReadonlySet<MachineId>;
  localProjectMachineIds: ReadonlySet<MachineId>;
  cloudMachines: readonly CloudMachineSummary[];
  cloudMachinesById: ReadonlyMap<MachineId, CloudMachineSummary>;
  realOnlineMachineIds: ReadonlySet<MachineId>;
  wakingCloudMachineIds: ReadonlySet<MachineId>;
  onlineMachineResources: ReadonlyMap<MachineId, LodyMachinePresenceResources>;
  selectedMachineId: MachineId | null;
  activeRoleMachineId?: MachineId | null;
  t: TFunction;
}): MobileProjectMachineItem[] {
  const {
    machines,
    onlineMachineIds,
    localProjectMachineIds,
    cloudMachines,
    cloudMachinesById,
    realOnlineMachineIds,
    wakingCloudMachineIds,
    onlineMachineResources,
    selectedMachineId,
    activeRoleMachineId,
    t,
  } = args;

  const items: MobileProjectMachineItem[] = [];
  const seenIds = new Set<MachineId>();

  for (const machine of machines.values()) {
    const cloudMachine = cloudMachinesById.get(machine.id);
    if (cloudMachine && !isReadyCloudMachineLifecycle(cloudMachine.lifecycleState)) {
      continue;
    }
    const isReadyCloud = Boolean(
      cloudMachine && isReadyCloudMachineLifecycle(cloudMachine.lifecycleState)
    );
    const shouldInclude =
      onlineMachineIds.has(machine.id) ||
      localProjectMachineIds.has(machine.id) ||
      isReadyCloud ||
      machine.id === selectedMachineId ||
      machine.id === activeRoleMachineId;
    if (!shouldInclude) continue;

    seenIds.add(machine.id);
    const cloudDisplay = cloudMachine
      ? buildCloudMachineDisplayInfo({
          cloudMachine,
          isRealOnline: realOnlineMachineIds.has(machine.id),
          isWaking: wakingCloudMachineIds.has(machine.id),
        })
      : null;

    items.push({
      id: machine.id,
      name: machine.name,
      online: onlineMachineIds.has(machine.id),
      cloud: cloudDisplay,
      disabledReason:
        !cloudMachine && !onlineMachineIds.has(machine.id) && machine.id !== selectedMachineId
          ? t('chat.machineSelector.offline', 'Offline')
          : undefined,
      resources: onlineMachineIds.has(machine.id)
        ? onlineMachineResources.get(machine.id)
        : undefined,
    });
  }

  for (const cloudMachine of cloudMachines) {
    if (!isProvisioningCloudMachineLifecycle(cloudMachine.lifecycleState)) continue;
    const machineId = cloudMachine.lodyMachineId as MachineId;
    if (seenIds.has(machineId)) continue;
    seenIds.add(machineId);
    const cloudDisplay = buildCloudMachineDisplayInfo({
      cloudMachine,
      isRealOnline: false,
      isWaking: false,
    });
    items.push({
      id: machineId,
      name: cloudMachine.displayName,
      online: false,
      cloud: cloudDisplay,
      disabledReason: formatCloudMachineDisplayStateShortLabel('provisioning', t),
      resources: undefined,
    });
  }

  return items.sort((left, right) => left.name.localeCompare(right.name));
}

export function formatCloudMachineLastError(
  lastError: string | null | undefined,
  t: TFunction
): string | undefined {
  const trimmed = lastError?.trim();
  if (!trimmed) {
    return undefined;
  }
  if (isUnsafeRawCloudMachineError(trimmed)) {
    return t(
      'cloudMachines.compute.errorFallback',
      'Cloud machine encountered an error. Try waking it again, or remove and recreate it.'
    );
  }
  return trimmed;
}

export function getCloudMachineErrorCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null || !('data' in error)) {
    return null;
  }
  const data = (error as { data?: unknown }).data;
  if (
    typeof data === 'object' &&
    data !== null &&
    'code' in data &&
    typeof (data as { code?: unknown }).code === 'string'
  ) {
    return (data as { code: string }).code;
  }
  return null;
}

const REDEMPTION_ERROR_MESSAGES: Record<
  CloudMachineRedemptionErrorCode,
  { key: string; defaultValue: string }
> = {
  e2ee_workspace_unsupported: {
    key: 'cloudMachines.errors.e2eeWorkspaceUnsupported',
    defaultValue: 'Cloud Machines are currently supported in standard workspaces only.',
  },
  rate_limited: {
    key: 'cloudMachines.errors.rateLimited',
    defaultValue: 'Too many verification attempts. Please wait a moment and try again.',
  },
  invalid_signature_format: {
    key: 'cloudMachines.errors.invalidSignatureFormat',
    defaultValue: 'Access signature format is invalid. Check that you pasted the full signature.',
  },
  invalid_signature: {
    key: 'cloudMachines.errors.invalidSignature',
    defaultValue: 'This access signature could not be verified. Check it and try again.',
  },
  signature_expired: {
    key: 'cloudMachines.errors.signatureExpired',
    defaultValue: 'This access signature has expired. Request a fresh signature.',
  },
  signature_workspace_mismatch: {
    key: 'cloudMachines.errors.signatureWorkspaceMismatch',
    defaultValue: 'This access signature was issued for a different workspace.',
  },
  workspace_not_whitelisted: {
    key: 'cloudMachines.errors.workspaceNotWhitelisted',
    defaultValue: 'This workspace is not eligible for this access signature.',
  },
  grant_revoked: {
    key: 'cloudMachines.errors.grantRevoked',
    defaultValue: 'Cloud Machines access for this workspace has been revoked.',
  },
  signature_nonce_mismatch: {
    key: 'cloudMachines.errors.signatureNonceMismatch',
    defaultValue: 'This access signature is no longer valid or has already been replaced.',
  },
  signing_not_configured: {
    key: 'cloudMachines.errors.signingNotConfigured',
    defaultValue: 'Cloud Machine verification is not available on this server yet.',
  },
};

export function mapCloudMachineRedemptionError(error: unknown, t: TFunction): string {
  if (isConvexUnauthenticatedError(error)) {
    return t('login.sessionRefreshing', 'Refreshing your session. Please try again in a moment.');
  }
  const code = getCloudMachineErrorCode(error);
  if (code && code in REDEMPTION_ERROR_MESSAGES) {
    const entry = REDEMPTION_ERROR_MESSAGES[code as CloudMachineRedemptionErrorCode];
    return t(entry.key, entry.defaultValue);
  }
  return t(
    'cloudMachines.errors.redemptionFailed',
    'Could not verify this access signature. Please try again.'
  );
}

const OPERATION_ERROR_MESSAGES: Record<string, { key: string; defaultValue: string }> = {
  quota_exceeded: {
    key: 'cloudMachines.errors.quotaExceeded',
    defaultValue: 'This workspace has reached its cloud machine quota.',
  },
  machine_busy: {
    key: 'cloudMachines.errors.machineBusy',
    defaultValue:
      'Cloud machine is busy with another operation. Please wait a moment and try again.',
  },
  tonbo_machine_cleanup_pending: {
    key: 'cloudMachines.errors.cleanupPending',
    defaultValue: 'The previous cloud machine is still cleaning up. Please try again in a moment.',
  },
  shape_not_allowed: {
    key: 'cloudMachines.errors.shapeNotAllowed',
    defaultValue: 'Selected compute size is not enabled for this workspace.',
  },
  grant_not_active: {
    key: 'cloudMachines.errors.grantNotActive',
    defaultValue: 'Cloud Machines access is not active for this workspace.',
  },
  not_authorized: {
    key: 'cloudMachines.errors.notAuthorized',
    defaultValue: 'Only workspace admins can perform this cloud machine action.',
  },
  tonbo_not_configured: {
    key: 'cloudMachines.errors.serviceUnavailable',
    defaultValue: 'Cloud Machines service is not configured on this server yet.',
  },
  daemon_boot_failed: {
    key: 'cloudMachines.errors.daemonBootFailed',
    defaultValue: 'Cloud machine started, but the Lody daemon failed to come online. Please retry.',
  },
};

export function mapCloudMachineOperationError(
  error: unknown,
  fallback: string,
  t: TFunction
): string {
  if (isConvexUnauthenticatedError(error)) {
    return t('login.sessionRefreshing', 'Refreshing your session. Please try again in a moment.');
  }
  const code = getCloudMachineErrorCode(error);
  if (code && code in OPERATION_ERROR_MESSAGES) {
    const entry = OPERATION_ERROR_MESSAGES[code]!;
    return t(entry.key, entry.defaultValue);
  }
  if (code && code in REDEMPTION_ERROR_MESSAGES) {
    const entry = REDEMPTION_ERROR_MESSAGES[code as CloudMachineRedemptionErrorCode];
    return t(entry.key, entry.defaultValue);
  }
  if (
    isConvexError(error) ||
    (error instanceof Error && error.message.trimStart().startsWith('[CONVEX '))
  ) {
    return fallback;
  }
  return error instanceof Error && error.message ? error.message : fallback;
}
