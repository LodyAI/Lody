import type { AcpCapabilityAuthority, AcpCapabilityCacheEntry } from '@lody/shared';

export type NativeSteerSupport = 'supported' | 'unsupported' | 'unknown';

export function resolveNativeSteerSupport(
  authority: AcpCapabilityAuthority,
  capability: Pick<AcpCapabilityCacheEntry, 'acknowledgedSteer'> | undefined
): NativeSteerSupport {
  if (authority !== 'authoritative') return 'unknown';
  if (capability?.acknowledgedSteer === true) return 'supported';
  if (capability?.acknowledgedSteer === false) return 'unsupported';
  return 'unknown';
}

export function shouldRequestNativeQueueSteer(
  authority: AcpCapabilityAuthority,
  capability: Pick<AcpCapabilityCacheEntry, 'acknowledgedSteer'> | undefined
): boolean {
  return resolveNativeSteerSupport(authority, capability) === 'supported';
}

export type QueuedItemPrimaryAction = 'send' | 'steer' | 'interrupt-and-send';

/**
 * Resolve the primary immediate-send action for one queued row.
 *
 * While idle (`sendWhileIdle`), every row offers Send. While a turn is running,
 * native steering serves every row; without native steering, only the first row
 * or a paused row offers the interrupt-and-send fallback (matching
 * `handleSteerQueuedMessage`).
 */
export function resolveQueuedItemPrimaryAction(options: {
  showSteerAction: boolean;
  isFirst: boolean;
  nativeSteerAvailable: boolean;
  sendWhileIdle?: boolean;
  paused?: boolean;
}): QueuedItemPrimaryAction | null {
  if (!options.showSteerAction) return null;
  if (options.sendWhileIdle) return 'send';
  if (options.nativeSteerAvailable) return 'steer';
  if (options.isFirst || options.paused) return 'interrupt-and-send';
  return null;
}

/**
 * The first row always offers an immediate send fallback: without native
 * steering it falls back to interrupt-and-send, which is only meaningful for
 * the item the queue drains next. Later unpaused rows offer Steer only when
 * native steering can deliver THAT item; there is no fallback for them.
 */
export function shouldShowQueuedItemSteer(options: {
  showSteerAction: boolean;
  isFirst: boolean;
  nativeSteerAvailable: boolean;
}): boolean {
  return resolveQueuedItemPrimaryAction(options) !== null;
}
