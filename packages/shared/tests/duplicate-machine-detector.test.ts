import { describe, expect, it } from 'vitest';
import {
  DuplicateMachineDetector,
  LODY_PRESENCE_HEARTBEAT_MS as BEAT,
  LODY_PRESENCE_TTL_MS,
  getLodyMachinePresenceKey,
  type LodyPresenceInstanceId,
  type LodyPresenceStateMap,
  type MachineId,
} from '../src';

const machineId = 'machine-1' as MachineId;

/** One presence snapshot: the heartbeat time of each instance that has an entry. */
const snapshot = (
  heartbeats: Record<string, number>,
  id: MachineId = machineId
): LodyPresenceStateMap =>
  Object.fromEntries(
    Object.entries(heartbeats).map(([instance, updatedAt]) => {
      const instanceId = instance as LodyPresenceInstanceId;
      return [
        getLodyMachinePresenceKey(id, instanceId),
        { kind: 'machine' as const, machineId: id, instanceId, updatedAt },
      ];
    })
  );

describe('DuplicateMachineDetector', () => {
  it('reports two daemons whose heartbeats both advance, until one stops', () => {
    const detector = new DuplicateMachineDetector();
    expect(detector.observe(snapshot({ a: 1, b: 1 }), 0).size).toBe(0);
    expect(detector.observe(snapshot({ a: 2, b: 1 }), BEAT).size).toBe(0);
    expect([...detector.observe(snapshot({ a: 2, b: 2 }), BEAT)]).toEqual([machineId]);
    // b quits; its entry lingers but no longer advances.
    const afterTtl = BEAT + LODY_PRESENCE_TTL_MS;
    expect(detector.observe(snapshot({ a: 3, b: 2 }), afterTtl).size).toBe(0);
  });

  it('ignores the entry a crashed daemon leaves beside its replacement', () => {
    const detector = new DuplicateMachineDetector();
    // This observer saw the first daemon alive before it crashed.
    detector.observe(snapshot({ old: 1 }), 0);
    detector.observe(snapshot({ old: 2 }), 1);
    for (let beat = 0; beat < 4; beat += 1) {
      expect(detector.observe(snapshot({ old: 2, new: 10 + beat }), 2 + beat).size).toBe(0);
    }
  });

  it('ignores a restart that happened while the observer was disconnected', () => {
    const detector = new DuplicateMachineDetector();
    detector.observe(snapshot({ old: 1 }), 0);
    // The old daemon beat again, crashed and was replaced before the next snapshot.
    detector.observe(snapshot({ old: 2, new: 3 }), 10);
    expect(detector.observe(snapshot({ old: 2, new: 4 }), 11).size).toBe(0);
  });

  it('compares each sender only with itself, so a skewed clone is still found', () => {
    const detector = new DuplicateMachineDetector();
    detector.observe(snapshot({ a: 1_000_000, b: 5 }), 0);
    expect([...detector.observe(snapshot({ a: 1_000_001, b: 6 }), BEAT)]).toEqual([machineId]);
  });

  it('keeps different machines apart', () => {
    const detector = new DuplicateMachineDetector();
    const both = (beat: number) => ({
      ...snapshot({ a: beat }),
      ...snapshot({ b: beat }, 'machine-2' as MachineId),
    });
    detector.observe(both(1), 0);
    expect(detector.observe(both(2), BEAT).size).toBe(0);
  });
});
