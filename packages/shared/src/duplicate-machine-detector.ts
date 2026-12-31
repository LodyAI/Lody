import type { MachineId } from './index';
import { LODY_PRESENCE_TTL_MS, type LodyPresenceStateMap } from './presence';

/** `CliRuntimeIssue.code` prefix for a second daemon using this machine's ID in one workspace. */
export const DUPLICATE_MACHINE_ID_ISSUE_CODE = 'duplicate_machine_id';

type Heartbeat = {
  machineId: MachineId;
  updatedAt: number;
  lastAdvanceAtMs?: number;
  /** Instances that were already known when this one advanced again. */
  outlived: Set<string>;
};

/**
 * Finds machine IDs that two running daemons share, from successive presence snapshots.
 *
 * A second entry alone proves nothing: a crashed daemon's entry stays fresh for the whole TTL
 * beside its replacement. Two daemons are running only when each one's heartbeat advances after
 * the other was already seen, which a dead daemon's never does.
 *
 * Feed it one transport's snapshots. A Rust daemon uses a different instance ID on the desktop's
 * local plane, so a merged local and cloud snapshot would look like two daemons.
 */
export class DuplicateMachineDetector {
  private readonly heartbeats = new Map<string, Heartbeat>();

  /** `nowMs` is the observer's clock; sender timestamps are only compared with themselves. */
  observe(states: LodyPresenceStateMap, nowMs: number): Set<MachineId> {
    const known = new Set(this.heartbeats.keys());
    for (const [key, state] of Object.entries(states)) {
      if (state.kind !== 'machine') continue;
      const heartbeat = this.heartbeats.get(key);
      if (!heartbeat) {
        this.heartbeats.set(key, {
          machineId: state.machineId,
          updatedAt: state.updatedAt,
          outlived: new Set(),
        });
        continue;
      }
      if (state.updatedAt <= heartbeat.updatedAt) continue;
      heartbeat.updatedAt = state.updatedAt;
      heartbeat.lastAdvanceAtMs = nowMs;
      for (const other of known) if (other !== key) heartbeat.outlived.add(other);
    }
    for (const key of known) {
      if (states[key]?.kind === 'machine') continue;
      this.heartbeats.delete(key);
      for (const heartbeat of this.heartbeats.values()) heartbeat.outlived.delete(key);
    }

    const advancing = [...this.heartbeats].filter(
      ([, heartbeat]) =>
        heartbeat.lastAdvanceAtMs !== undefined &&
        nowMs - heartbeat.lastAdvanceAtMs < LODY_PRESENCE_TTL_MS
    );
    const duplicates = new Set<MachineId>();
    for (const [key, heartbeat] of advancing) {
      const shared = advancing.some(
        ([otherKey, other]) =>
          other.machineId === heartbeat.machineId &&
          heartbeat.outlived.has(otherKey) &&
          other.outlived.has(key)
      );
      if (shared) duplicates.add(heartbeat.machineId);
    }
    return duplicates;
  }
}
