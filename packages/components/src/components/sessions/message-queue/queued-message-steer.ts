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

/**
 * The first row always offers Steer: without native steering it falls back to
 * interrupt-and-send, which is only meaningful for the item the queue drains
 * next. Later rows offer Steer only when native steering can deliver THAT item;
 * there is no fallback for them.
 */
export function shouldShowQueuedItemSteer(options: {
  showSteerAction: boolean;
  isFirst: boolean;
  nativeSteerAvailable: boolean;
}): boolean {
  return options.showSteerAction && (options.isFirst || options.nativeSteerAvailable);
}

export type QueuedItemPrimaryAction = 'send' | 'steer' | 'interrupt-and-send';

/**
 * Resolve which queued row is already handed off for automatic promotion:
 * either the user requested interrupt-and-send on the unpaused head and we are
 * waiting for the active turn to exit, or the active turn is finalizing after
 * marking its assistant row finished and is about to drain the unpaused head.
 */
export function resolvePendingSendQueueCid(options: {
  headItem: { $cid: string; paused?: boolean } | undefined;
  activeAssistantTurnId: string | undefined;
  isSessionWorking: boolean;
  isFinalizing: boolean;
  interrupting: { cid: string; turnId: string } | null;
}): string | null {
  const { headItem, activeAssistantTurnId, isSessionWorking, isFinalizing, interrupting } = options;
  if (!headItem || headItem.paused === true) return null;
  if (
    interrupting &&
    headItem.$cid === interrupting.cid &&
    (isSessionWorking || activeAssistantTurnId === interrupting.turnId) &&
    (!activeAssistantTurnId || activeAssistantTurnId === interrupting.turnId)
  ) {
    return interrupting.cid;
  }
  if (isFinalizing && !activeAssistantTurnId) {
    return headItem.$cid;
  }
  return null;
}

/**
 * The queued row's primary action. Idle sends now, native steering steers the
 * running turn, and the fallback interrupts that turn and sends instead.
 * Callers pass `nativeSteerAvailable` already gated by `isSessionActive` so
 * the label matches what `handleSteerQueuedMessage` will actually do.
 */
export function resolveQueuedItemPrimaryAction(options: {
  sendWhileIdle: boolean;
  nativeSteerAvailable: boolean;
}): QueuedItemPrimaryAction {
  if (options.sendWhileIdle) return 'send';
  return options.nativeSteerAvailable ? 'steer' : 'interrupt-and-send';
}
