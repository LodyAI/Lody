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

type ReadSetResult =
  | { readonly status: 'ok'; readonly values: Set<string> }
  | { readonly status: 'absent' }
  | { readonly status: 'error' };

function readSet(storage: Storage | null, key: string): ReadSetResult {
  if (!storage) return { status: 'error' };
  try {
    const raw = storage.getItem(key);
    if (raw === null) return { status: 'absent' };
    const parsed: unknown = JSON.parse(raw);
    return {
      status: 'ok',
      values: new Set(Array.isArray(parsed) ? parsed.filter((v) => typeof v === 'string') : []),
    };
  } catch {
    return { status: 'error' };
  }
}

function addToSet(storage: Storage | null, key: string, ids: Iterable<string>): boolean {
  if (!storage) return false;
  try {
    const existing = readSet(storage, key);
    const current = existing.status === 'ok' ? existing.values : [];
    storage.setItem(key, JSON.stringify([...new Set([...current, ...ids])]));
    return true;
  } catch {
    return false;
  }
}

/** This device approved `deviceId` itself, so its admission must not raise an alert. */
export function markE2eeDeviceSelfApproved(
  storage: Storage | null,
  workspaceId: string,
  deviceId: string
): void {
  addToSet(storage, approvedKey(workspaceId), [deviceId]);
}

/**
 * Devices in the verified ledger that this client has not yet seen and did not approve.
 * The first look at a workspace records the current devices as the baseline and alerts for
 * none of them, so history never floods a new client. When storage is unavailable or
 * unwritable, alerts are kept visible instead of being silently suppressed.
 */
export function newE2eeDeviceAlerts(
  storage: Storage | null,
  accountId: string,
  workspaceId: string,
  devices: E2eeManagementState['devices']
): NewDeviceAlert[] {
  const selfUser = devices.find((device) => device.self)?.cryptoUserId;
  const ownDevice = (device: Device) => selfUser !== undefined && device.cryptoUserId === selfUser;
  const known = devices.filter(
    (device): device is Device & { deviceId: string } =>
      device.deviceId !== undefined && device.kind !== 'recovery'
  );
  // Another member's device concerns only a viewer who can remove it; anyone else could
  // neither confirm it nor act on it, so the alert would be noise. Such a device is still
  // recorded as seen, so a later promotion does not raise alerts for old devices.
  const admitted = known.filter((device) => ownDevice(device) || device.mayRevoke);
  const key = seenKey(accountId, workspaceId);
  const seenResult = readSet(storage, key);
  const approvedResult = readSet(storage, approvedKey(workspaceId));
  const approved = approvedResult.status === 'ok' ? approvedResult.values : new Set<string>();
  const toAlert = (d: Device & { deviceId: string }): NewDeviceAlert => ({
    deviceId: d.deviceId,
    own: ownDevice(d),
  });
  if (seenResult.status === 'absent') {
    const saved = addToSet(
      storage,
      key,
      known.map((device) => device.deviceId)
    );
    if (saved) return [];
    return admitted.filter((d) => !d.self && !approved.has(d.deviceId)).map(toAlert);
  }
  if (seenResult.status === 'error') {
    return admitted.filter((d) => !d.self && !approved.has(d.deviceId)).map(toAlert);
  }
  const quiet = known.filter((d) => !admitted.includes(d) && !seenResult.values.has(d.deviceId));
  if (quiet.length > 0)
    addToSet(
      storage,
      key,
      quiet.map((device) => device.deviceId)
    );
  return admitted
    .filter((d) => !d.self && !seenResult.values.has(d.deviceId) && !approved.has(d.deviceId))
    .map(toAlert);
}

export function dismissE2eeDeviceAlerts(
  storage: Storage | null,
  accountId: string,
  workspaceId: string,
  deviceIds: readonly string[]
): void {
  addToSet(storage, seenKey(accountId, workspaceId), deviceIds);
}
