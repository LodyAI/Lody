import type { E2eeManagementState } from '@lody/platform';

/** The devices in a workspace's verified ledger: `undefined` until it is read, `null` where it
 * cannot be. */
export type LedgerDevices = E2eeManagementState['devices'] | null | undefined;

/**
 * Whether another device backed up a workspace that this one has no record of (`notSet`). A
 * record stays on the device that made the backup. The ledger does not: it lists the account's
 * recovery device once any device set recovery up. `ready` does not prove that the current
 * recovery opens the workspace: replacing it elsewhere leaves the old device in the ledgers of
 * workspaces the replacing device could not open.
 */
export function backedUpElsewhere(
  devices: LedgerDevices
): 'ready' | 'missing' | 'loading' | 'unknown' {
  if (!devices) return devices === null ? 'unknown' : 'loading';
  const me = devices.find((device) => device.self)?.cryptoUserId;
  return devices.some(
    (device) => device.kind === 'recovery' && me !== undefined && device.cryptoUserId === me
  )
    ? 'ready'
    : 'missing';
}
