import type { RecoveryPlan, RecoveryPort } from '@/components/settings/e2ee/recovery-port';

/** What a device without access can do with the account's recovery. */
export interface E2eeDeviceRecovery {
  /** Whether this device can attempt a passkey ceremony. */
  passkeyAvailable: boolean;
  /** What the account set up; undefined while that is unread or cannot be read. */
  plan?: Pick<RecoveryPlan, 'hasVault' | 'methods'>;
  /** Restores every workspace the recovery covers onto this device. */
  restore: RecoveryPort['restore'];
  /** This workspace was restored: open it, or its devices, where a lost one is removed. */
  onRecovered: (open?: 'devices') => void;
  /** Re-reads this device's status, the only authority on whether this workspace is open.
   * It never ends the pending request. */
  onCheck?: () => void;
  checking?: boolean;
}

/** A passkey may open this account's recovery here. A new device cannot tell whether one
 * was set up, so only a definite no rules it out. */
export const passkeyMayOpen = ({ passkeyAvailable, plan }: E2eeDeviceRecovery) =>
  passkeyAvailable && plan?.methods?.hasPasskey !== false;
