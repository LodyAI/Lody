import type { E2eeManagementState } from '@lody/platform';

/** Device IDs this client has already accounted for, per account and workspace. */
const SEEN_PREFIX = 'lody.e2ee.deviceSeen.v1:';
/** Devices this browser profile approved itself; an approval is never an alert. */
const APPROVED_PREFIX = 'lody.e2ee.deviceApproved.v1:';

type Device = E2eeManagementState['devices'][number];
export interface NewDeviceAlert {
  deviceId: string;
  /** Another device of the viewer's own account, as opposed to another member's. */
  own: boolean;
}

const seenKey = (accountId: string, workspaceId: string) =>
  `${SEEN_PREFIX}${JSON.stringify([accountId, workspaceId])}`;
const approvedKey = (workspaceId: string) => `${APPROVED_PREFIX}${workspaceId}`;

function readSet(storage: Storage, key: string): Set<string> | null {
  try {
    const raw = storage.getItem(key);
    if (raw === null) return null;
    const parsed: unknown = JSON.parse(raw);
    return new Set(Array.isArray(parsed) ? parsed.filter((v) => typeof v === 'string') : []);
  } catch {
    return null;
  }
}

function addToSet(storage: Storage, key: string, ids: Iterable<string>): void {
  try {
    storage.setItem(key, JSON.stringify([...new Set([...(readSet(storage, key) ?? []), ...ids])]));
  } catch {
    // Display only: a full store re-raises the notice, never hides a device.
  }
}

/** This device approved `deviceId` itself, so its admission must not raise an alert. */
export function markE2eeDeviceSelfApproved(
  storage: Storage,
  workspaceId: string,
  deviceId: string
): void {
  addToSet(storage, approvedKey(workspaceId), [deviceId]);
}

/**
 * Devices in the verified ledger that this client has not yet seen and did not approve.
 * The first look at a workspace records the current devices as the baseline and alerts for
 * none of them, so history never floods a new client.
 */
export function newE2eeDeviceAlerts(
  storage: Storage,
  accountId: string,
  workspaceId: string,
  devices: E2eeManagementState['devices']
): NewDeviceAlert[] {
  const admitted = devices.filter(
    (device): device is Device & { deviceId: string } =>
      device.deviceId !== undefined && device.kind !== 'recovery'
  );
  const key = seenKey(accountId, workspaceId);
  const seen = readSet(storage, key);
  if (!seen) {
    addToSet(
      storage,
      key,
      admitted.map((device) => device.deviceId)
    );
    return [];
  }
  const approved = readSet(storage, approvedKey(workspaceId)) ?? new Set<string>();
  const selfUser = devices.find((device) => device.self)?.cryptoUserId;
  return admitted
    .filter((d) => !d.self && !seen.has(d.deviceId) && !approved.has(d.deviceId))
    .map((d) => ({
      deviceId: d.deviceId,
      own: selfUser !== undefined && d.cryptoUserId === selfUser,
    }));
}

export function dismissE2eeDeviceAlerts(
  storage: Storage,
  accountId: string,
  workspaceId: string,
  deviceIds: readonly string[]
): void {
  addToSet(storage, seenKey(accountId, workspaceId), deviceIds);
}
