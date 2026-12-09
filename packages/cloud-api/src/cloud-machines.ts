export type CloudMachineShape = 'm-4' | 'm-8' | 'b-16';

export type CloudMachineGrantStatus = 'none' | 'invited' | 'active' | 'revoked';

export type CloudMachineLifecycleState =
  | 'provisioning'
  | 'ready'
  | 'updating_spec'
  | 'error'
  | 'removing'
  | 'removed';

export type CloudMachinePowerState = 'asleep' | 'waking' | 'awake' | 'stopping' | 'unknown';

export type CloudMachineProvisionStage =
  | 'creating_volume'
  | 'creating_machine'
  | 'booting_daemon'
  | 'waiting_for_online';

export type CloudMachineWorkspaceAccess = {
  workspaceId: string;
  supported: boolean;
  unsupportedReason?: 'e2ee_workspace';
  status: CloudMachineGrantStatus;
  maxMachines: number;
  activeMachineCount: number;
  readyMachineCount?: number;
  provisioningMachineCount?: number;
  defaultShape: CloudMachineShape;
  allowedShapes: CloudMachineShape[];
  region: string;
  activatedAt: number | null;
};

export type CloudMachineSummary = {
  id: string;
  workspaceId: string;
  lodyMachineId: string;
  displayName: string;
  shape: CloudMachineShape;
  appliedShape: CloudMachineShape | null;
  lifecycleState: CloudMachineLifecycleState;
  powerState: CloudMachinePowerState;
  provisionStage?: CloudMachineProvisionStage | null;
  provisionStartedAt?: number | null;
  region: string;
  lastWokenAt: number | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
};

export type CloudMachineRedemptionErrorCode =
  | 'e2ee_workspace_unsupported'
  | 'rate_limited'
  | 'invalid_signature_format'
  | 'invalid_signature'
  | 'signature_expired'
  | 'signature_workspace_mismatch'
  | 'workspace_not_whitelisted'
  | 'grant_revoked'
  | 'signature_nonce_mismatch'
  | 'signing_not_configured';
