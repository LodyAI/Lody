import type { TFunction } from 'i18next';
import type {
  CloudMachineLifecycleState,
  CloudMachinePowerState,
  CloudMachineRedemptionErrorCode,
  CloudMachineShape,
  CloudMachineSummary,
} from '@lody/cloud-api';
import {
  isConvexError,
  isConvexUnauthenticatedError,
  machineSupportsScheduledMessagesProtocol,
  machineSupportsSchedulesProtocol,
  type MachineId,
} from '@lody/shared';

type ScheduleCapabilityCarrier = Parameters<typeof machineSupportsSchedulesProtocol>[0];

export type CloudMachineDisplayState =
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
  if (cloudMachine.lifecycleState === 'updating_spec') {
    return 'updating_spec';
  }
  if (
    isWaking ||
    cloudMachine.powerState === 'waking' ||
    cloudMachine.lifecycleState === 'provisioning'
  ) {
    return 'waking';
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
  cloudMachine: Pick<CloudMachineSummary, 'lifecycleState' | 'powerState' | 'shape' | 'region'>;
  isRealOnline: boolean;
  isWaking: boolean;
}): CloudMachineDisplayInfo {
  return {
    shape: args.cloudMachine.shape,
    region: args.cloudMachine.region,
    displayState: resolveCloudMachineDisplayState(args),
  };
}

export function formatCloudMachineDisplayStateLabel(
  state: CloudMachineDisplayState | CloudMachinePowerState | string,
  t: TFunction
): string {
  switch (state) {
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

export function isCloudMachineWakeable(
  machine: { lifecycleState: CloudMachineLifecycleState | string } | null | undefined
): boolean {
  return machine?.lifecycleState === 'ready';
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

export function formatCloudMachineLastError(
  lastError: string | null | undefined,
  t: TFunction
): string | undefined {
  if (!lastError || !lastError.trim()) {
    return undefined;
  }
  return t(
    'cloudMachines.compute.errorFallback',
    'Cloud machine encountered an error. Try waking it again, or remove and recreate it.'
  );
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

export function mapCloudMachineOperationError(
  error: unknown,
  fallback: string,
  t: TFunction
): string {
  if (isConvexUnauthenticatedError(error)) {
    return t('login.sessionRefreshing', 'Refreshing your session. Please try again in a moment.');
  }
  const code = getCloudMachineErrorCode(error);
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
