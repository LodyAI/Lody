import { describe, expect, it, vi } from 'vitest';
import { getMachineFlockDocId } from '../src/machine-flock';
import { getScheduleRegistryFlockDocId } from '../src/schedule-registry';
import { getWorkspaceFlockDocId } from '../src/workspace-flock';
import type { MachineId, SessionId, WorkspaceId } from '../src/ids';
import { getLoroSessionHistoryStreamId } from '../src/loro-streams-routing';
import {
  encryptedContentRoom,
  encryptedRoostHistoryRoom,
  encryptedRoostRoom,
  encryptedWorkspaceRoom,
  encryptedWorkspaceResolver,
  workspaceSupports,
  createWorkspaceEpochTransitionLegacy,
} from '../src/workspace-streams-content';

describe('encrypted workspace room domains', () => {
  it('admits protected shortcut index and body rooms', () => {
    const resolve = encryptedWorkspaceResolver('workspace', () => native(0));
    expect(workspaceSupports({ mode: 'protected' }, 'shortcuts')).toBe(true);
    expect(resolve({ kind: 'flock', flockDocId: 'workspace:shortcut-index' }).mode).toBe(
      'protected'
    );
    expect(
      encryptedWorkspaceRoom('workspace', { kind: 'doc', docId: 'workspace:shortcut:body' })
    ).toEqual({ resource: 'doc:workspace:shortcut:body', model: 'loro' });
    expect(() => resolve({ kind: 'flock', flockDocId: 'other:shortcut-index' })).toThrow();
  });
  const workspace = 'room-owner' as WorkspaceId;
  it('protects the device notes of this workspace only', () => {
    expect(
      encryptedWorkspaceRoom(workspace, { kind: 'flock', flockDocId: `${workspace}:dn` })
    ).toEqual({ resource: `flock:${workspace}:dn`, model: 'flock' });
    expect(() =>
      encryptedWorkspaceRoom(workspace, { kind: 'flock', flockDocId: 'other:dn' })
    ).toThrow('Encrypted workspace room is unavailable');
  });
  it('rejects other workspaces and all unimplemented Flock domains', () => {
    for (const flockDocId of [
      getMachineFlockDocId('other' as WorkspaceId, 'local' as MachineId),
      getWorkspaceFlockDocId('other' as WorkspaceId),
      getScheduleRegistryFlockDocId('other' as WorkspaceId),
      'wf',
      'mf:local',
      `${workspace}:schedule:registry`,
      `${workspace}:collab:index`,
      `other:fi:session`,
      `${workspace}:fi:`,
      `${workspace}:fis:session:extra`,
    ])
      expect(() => encryptedWorkspaceRoom(workspace, { kind: 'flock', flockDocId })).toThrow(
        'Encrypted workspace room is unavailable'
      );
  });

  it('admits workspace-owned Roost session history rooms while keeping Stage 1 IPC closed and resisting prototype/getter tampering', () => {
    const sessionId = 'session-abc-123' as SessionId;
    const streamId = getLoroSessionHistoryStreamId(workspace, sessionId);
    expect(streamId).toBe(`${workspace}:sh:${sessionId}`);
    expect(() =>
      encryptedWorkspaceRoom(workspace, { kind: 'roost', streamId } as unknown as { kind: 'meta' })
    ).toThrow('Encrypted workspace room is unavailable');
    expect(encryptedRoostRoom(workspace, { kind: 'roost', streamId })).toEqual({
      resource: `roost:${workspace}:sh:${sessionId}`,
      model: 'roost',
    });
    expect(encryptedContentRoom(workspace, { kind: 'roost', streamId })).toEqual({
      resource: `roost:${workspace}:sh:${sessionId}`,
      model: 'roost',
    });
    expect(encryptedContentRoom(workspace, { kind: 'meta' })).toEqual({
      resource: 'meta',
      model: 'flock',
    });
    expect(encryptedContentRoom(workspace, { kind: 'doc', docId: 'session-1' })).toEqual({
      resource: 'doc:session-1',
      model: 'loro',
    });
    expect(() =>
      encryptedContentRoom(workspace, Object.create({ kind: 'roost', streamId }))
    ).toThrow('Encrypted workspace room is unavailable');
    expect(encryptedRoostHistoryRoom(workspace, sessionId)).toEqual({
      resource: `roost:${workspace}:sh:${sessionId}`,
      model: 'roost',
    });
    const inheritedRoost = Object.create({ kind: 'roost', streamId });
    expect(() => encryptedRoostRoom(workspace, inheritedRoost)).toThrow(
      'Encrypted workspace room is unavailable'
    );
    const inheritedDoc = Object.create({ kind: 'doc', docId: 'session-1' });
    expect(() => encryptedWorkspaceRoom(workspace, inheritedDoc)).toThrow(
      'Encrypted workspace room is unavailable'
    );
    let streamReads = 0;
    const statefulRoost = {
      kind: 'roost' as const,
      get streamId() {
        streamReads += 1;
        return streamReads === 1 ? streamId : `other:sh:${sessionId}`;
      },
    };
    expect(encryptedRoostRoom(workspace, statefulRoost)).toEqual({
      resource: `roost:${workspace}:sh:${sessionId}`,
      model: 'roost',
    });
    expect(streamReads).toBe(1);
    let flockReads = 0;
    const validFlockId = getWorkspaceFlockDocId(workspace);
    const statefulFlock = {
      kind: 'flock' as const,
      get flockDocId() {
        flockReads += 1;
        return flockReads === 1 ? validFlockId : getWorkspaceFlockDocId('other' as WorkspaceId);
      },
    };
    expect(encryptedWorkspaceRoom(workspace, statefulFlock)).toEqual({
      resource: `flock:${validFlockId}`,
      model: 'flock',
    });
    expect(flockReads).toBe(1);
    for (const invalidStreamId of [
      `other:sh:${sessionId}`,
      `${workspace}:s:${sessionId}`,
      `${workspace}:sh:`,
      `${workspace}:sh:a:b`,
      `${workspace}:sh:bad space`,
      `${workspace}:sh:bad/slash`,
      `${workspace}:sh:bad..dot`,
      `${workspace}:sh:非ASCII`,
      `_leading:sh:${sessionId}`,
      '',
    ]) {
      expect(() =>
        encryptedRoostRoom(workspace, { kind: 'roost', streamId: invalidStreamId })
      ).toThrow('Encrypted workspace room is unavailable');
    }
    expect(() => encryptedRoostHistoryRoom('_bad' as WorkspaceId, sessionId)).toThrow(
      'Encrypted workspace room is unavailable'
    );
    expect(() => encryptedRoostHistoryRoom(workspace, 'bad:session' as SessionId)).toThrow(
      'Encrypted workspace room is unavailable'
    );
  });
});

const request = {
  context: {
    protocol: 'loro-streams-crdt-payload-protection',
    version: 2,
    kind: 'update_batch',
  } as const,
  plaintext: new Uint8Array([7]),
  additionalData: () => new Uint8Array(),
};
const status = { epoch: 1, rotationRequired: false, hasCurrentKey: true };
const native = (epoch: number) => ({
  maxSealOverheadBytes: 4096,
  seal: async () => ({ header: new Uint8Array([3]), sealed: new Uint8Array([epoch]) }),
  open: async () => new Uint8Array([epoch]),
});
describe('availability-first epoch selection', () => {
  it('times out without stopping sends and discards a late installation receipt', async () => {
    vi.useFakeTimers();
    const gate = createWorkspaceEpochTransitionLegacy({ epoch: 0, timeoutMs: 20 });
    const release = Promise.withResolvers<typeof status>();
    try {
      gate.observe(status);
      const work = gate.transition({ install: () => release.promise });
      const result = work.catch((error: Error) => error.message);
      await vi.advanceTimersByTimeAsync(20);
      expect(await result).toBe('e2ee_key_update_timeout');
      await expect(
        gate.transition({
          install: async () => {
            throw new Error('duplicate installation owner');
          },
        })
      ).resolves.toBe(false);
      expect((await gate.provider(native).seal(request)).sealed).toEqual(new Uint8Array([0]));
      release.resolve(status);
      await release.promise;
      await Promise.resolve();
      expect(gate.epoch()).toBe(0);
      expect(await gate.transition({ install: async () => status })).toBe(true);
      expect(gate.epoch()).toBe(1);
    } finally {
      release.resolve(status);
      await gate.close();
      vi.useRealTimers();
    }
  });
  it('asks its owner to transition again once a timed-out installation settles', async () => {
    vi.useFakeTimers();
    let settled = 0;
    const gate = createWorkspaceEpochTransitionLegacy({
      epoch: 0,
      timeoutMs: 20,
      onLateInstallation: () => {
        settled++;
      },
    });
    const release = Promise.withResolvers<typeof status>();
    try {
      gate.observe(status);
      const work = gate.transition({ install: () => release.promise });
      const result = work.catch((error: Error) => error.message);
      await vi.advanceTimersByTimeAsync(20);
      expect(await result).toBe('e2ee_key_update_timeout');
      expect(settled).toBe(0);
      // Slow, not failed: the installation finishes after its deadline.
      release.resolve(status);
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(1);
      expect(gate.epoch()).toBe(0);
      expect(await gate.transition({ install: async () => status })).toBe(true);
      expect(gate.epoch()).toBe(1);
    } finally {
      release.resolve(status);
      await gate.close();
      vi.useRealTimers();
    }
  });
  it('never selects a keyless or superseded epoch and can retry the newer verified status', async () => {
    const gate = createWorkspaceEpochTransitionLegacy({ epoch: 0 });
    gate.observe(status);
    expect(
      await gate.transition({ install: async () => ({ ...status, hasCurrentKey: false }) })
    ).toBe(false);
    expect((await gate.provider(native).seal(request)).sealed).toEqual(new Uint8Array([0]));
    const release = Promise.withResolvers<typeof status>();
    const work = gate.transition({ install: () => release.promise });
    gate.observe({ ...status, epoch: 2 });
    release.resolve(status);
    expect(await work).toBe(false);
    expect(gate.epoch()).toBe(0);
    expect(await gate.transition({ install: async () => ({ ...status, epoch: 2 }) })).toBe(true);
    await gate.close();
  });
});

it('wipes plaintext returned to a retired content reader before rejecting its late result', async () => {
  const gate = createWorkspaceEpochTransitionLegacy({ epoch: 0 });
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const plaintext = Uint8Array.of(17, 23, 29);
  const provider = gate.provider(() => ({
    maxSealOverheadBytes: 4096,
    seal: async () => ({ header: Uint8Array.of(3), sealed: Uint8Array.of(1) }),
    open: async () => {
      entered.resolve();
      await release.promise;
      return plaintext;
    },
  }));
  const reading = provider.open({
    context: { protocol: 'loro-streams-crdt-payload-protection', version: 2, kind: 'update_batch' },
    header: Uint8Array.of(3),
    sealed: Uint8Array.of(1),
    additionalData: new Uint8Array(),
  });
  await entered.promise;
  const closing = gate.close();
  release.resolve();
  await expect(reading).rejects.toThrow('e2ee_closed');
  await closing;
  expect([...plaintext]).toEqual([0, 0, 0]);
});
