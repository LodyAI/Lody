import { decodeMemberKeyPackage } from '@lody/e2ee-client/member';
import { deviceIdOf } from '@lody/e2ee-core/protocol';
import { bytesToHex } from './e2ee-ledger-history';
import { LRUCache } from './lru-cache';

// Reading one package takes tens of milliseconds, and every render of a request asks.
const known = new LRUCache<string, string | null>(16);

const read = (keyPackageHex: string): string | null => {
  try {
    return bytesToHex(deviceIdOf(decodeMemberKeyPackage(keyPackageHex).request.keyBundle));
  } catch {
    return null;
  }
};

/** The device whose keys a join request carries, as lowercase hex; null where the package
 * cannot be read. For display and the device note only: the host verifies the package again
 * before it admits anyone. */
export function joiningDeviceId(keyPackageHex: string): string | null {
  const cached = known.get(keyPackageHex);
  if (cached !== undefined) return cached;
  const deviceId = read(keyPackageHex);
  known.set(keyPackageHex, deviceId);
  return deviceId;
}
