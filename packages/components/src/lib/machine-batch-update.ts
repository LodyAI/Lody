import type {
  MachineLifecycleCapability,
  ManagedDaemonUpgradeOptions,
  ManagedDaemonUpdateStatus,
} from '@lody/shared';
import { isCliVersionOutdated } from './machine-lifecycle-api';

/**
 * One-click update of every machine the requester owns. Each machine is still
 * updated through its own owner-only, backend-verified `machine/upgrade`; this
 * module only decides which machines are offered and how their progress reads.
 */

/** A switch that has not reconnected within this window is shown as failed. */
export const BATCH_SWITCH_TIMEOUT_MS = 5 * 60_000;

export type BatchMachineInput = {
  id: string;
  name: string;
  isOwn: boolean;
  isOnline: boolean;
  os?: string;
  cliVersion?: string;
  supportsManagedUpdates: boolean;
  /** `machine/status` capability; null while unknown or unreadable. */
  lifecycle: MachineLifecycleCapability | null;
  /** The `machine/status` read itself failed (transport or timeout), not the capability. */
  probeFailed?: boolean;
  /** The machine runs an Intel Mac build, which no newer release includes. */
  intelMac?: boolean;
  runningSessionCount: number;
};

export type DaemonChannel = ManagedDaemonUpgradeOptions['channel'];

/** A daemon's channel from its version's prerelease tag (`-next.*`, `-nightly.*`). */
export function daemonChannelOfVersion(version: string | undefined): DaemonChannel {
  const prerelease = /^\d+\.\d+\.\d+-([0-9A-Za-z.-]+)/.exec(version ?? '')?.[1];
  if (!prerelease) return 'stable';
  return prerelease.startsWith('nightly') ? 'nightly' : 'next';
}

/**
 * The newer release a machine can move to within its own channel, or undefined
 * when it already runs that channel's latest (or the latest is unknown).
 */
export function newerReleaseForMachine(
  cliVersion: string | undefined,
  latestByChannel: Partial<Record<DaemonChannel, string>> | null | undefined
): string | undefined {
  const latest = latestByChannel?.[daemonChannelOfVersion(cliVersion)];
  return isCliVersionOutdated(cliVersion, latest) ? latest : undefined;
}

export type BatchUnsupportedReason =
  | 'desktop'
  | 'foreground'
  | 'install'
  | 'intel-mac'
  | 'unknown'
  /** The status read never reached the machine; nothing is known about its install. */
  | 'unreachable';

export type BatchPlanRow = {
  machineId: string;
  name: string;
  kind: 'update' | 'up-to-date' | 'offline' | 'unsupported';
  reason?: BatchUnsupportedReason;
  currentVersion?: string;
  /** The machine's own channel; the batch never moves a machine across channels. */
  channel: DaemonChannel;
  /** Latest release of that channel; absent when it is unknown. */
  targetVersion?: string;
  runningSessionCount: number;
};

const unsupportedReason = (machine: BatchMachineInput): BatchUnsupportedReason => {
  if (!machine.lifecycle) return machine.probeFailed ? 'unreachable' : 'unknown';
  if (machine.lifecycle.launchMode === 'electron') return 'desktop';
  if (machine.lifecycle.launchMode === 'foreground') return 'foreground';
  return 'install';
};

export function planMachineBatchUpdate(
  machines: readonly BatchMachineInput[],
  latestByChannel: Partial<Record<DaemonChannel, string>>
): BatchPlanRow[] {
  return machines
    .filter((machine) => machine.isOwn)
    .map((machine): BatchPlanRow => {
      const channel = daemonChannelOfVersion(machine.cliVersion);
      const latestVersion = latestByChannel[channel];
      const row = {
        machineId: machine.id,
        name: machine.name,
        currentVersion: machine.cliVersion,
        channel,
        targetVersion: latestVersion,
        runningSessionCount: machine.runningSessionCount,
      };
      if (!machine.isOnline) return { ...row, kind: 'offline' };
      if (!latestVersion) return { ...row, kind: 'unsupported', reason: 'unknown' };
      if (!isCliVersionOutdated(machine.cliVersion, latestVersion))
        return { ...row, kind: 'up-to-date' };
      if (machine.intelMac) return { ...row, kind: 'unsupported', reason: 'intel-mac' };
      if (machine.supportsManagedUpdates && machine.lifecycle?.canRemoteUpgrade === true)
        return { ...row, kind: 'update' };
      return {
        ...row,
        kind: 'unsupported',
        reason:
          machine.lifecycle && !machine.supportsManagedUpdates
            ? 'install'
            : unsupportedReason(machine),
      };
    });
}

export type BatchRowStatus =
  | { kind: 'requesting' }
  | { kind: 'request-failed'; error: string }
  | { kind: 'waiting-idle' }
  | { kind: 'switching' }
  | { kind: 'updated' }
  | { kind: 'rolled-back' }
  | { kind: 'blocked' }
  | { kind: 'failed' }
  | { kind: 'timed-out' };

export function deriveBatchRowStatus(input: {
  request: 'requesting' | 'accepted' | 'failed';
  error?: string;
  target: string;
  isOnline: boolean;
  cliVersion?: string;
  updatePhase?: ManagedDaemonUpdateStatus['phase'];
  /** When the machine was first seen offline after acceptance. */
  offlineSinceMs?: number;
  nowMs: number;
}): BatchRowStatus {
  if (input.request === 'requesting') return { kind: 'requesting' };
  if (input.request === 'failed') return { kind: 'request-failed', error: input.error ?? '' };
  if (input.isOnline && input.cliVersion === input.target) return { kind: 'updated' };
  if (input.updatePhase === 'rolled-back') return { kind: 'rolled-back' };
  if (input.updatePhase === 'blocked') return { kind: 'blocked' };
  if (input.updatePhase === 'failed') return { kind: 'failed' };
  if (!input.isOnline) {
    // The 5-minute window counts from the switch (the old daemon going away),
    // never the wait for idle.
    if (
      input.offlineSinceMs !== undefined &&
      input.nowMs - input.offlineSinceMs >= BATCH_SWITCH_TIMEOUT_MS
    )
      return { kind: 'timed-out' };
    return { kind: 'switching' };
  }
  return { kind: 'waiting-idle' };
}

/**
 * Batch requests never confirm a channel change or a downgrade: a machine on
 * another channel, or already ahead, refuses the request and keeps running.
 */
export function batchUpgradeOptions(
  channel: ManagedDaemonUpgradeOptions['channel'],
  switchPolicy: ManagedDaemonUpgradeOptions['switchPolicy']
): ManagedDaemonUpgradeOptions {
  return {
    protocol: 1,
    channel,
    switchPolicy,
    confirmChannelChange: false,
    confirmDowngrade: false,
  };
}
