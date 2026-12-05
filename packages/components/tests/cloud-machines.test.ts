import { afterEach, describe, expect, it, vi } from 'vitest';
import i18next from 'i18next';
import type { CloudMachineRedemptionErrorCode, CloudMachineSummary } from '@lody/cloud-api';
import { api as cloudApi } from '@lody/cloud-api';
import { getFunctionName } from 'convex/server';
import { createStore } from 'jotai';
import {
  CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
  getLodyMachinePresenceKey,
  getServerNow,
  type LodyPresenceInstanceId,
  type MachineId,
  type MachineViewMeta,
} from '@lody/shared';
import { setWorkspaceCloudMachinesAtom } from '../src/atoms/cloud-machines';
import {
  onlineMachineIdsAtom,
  realOnlineMachineIdsAtom,
  setLodyPresenceStatesAtom,
} from '../src/atoms/presence';
import { cloudOperations } from '../src/lib/cloud-api-operations';
import {
  canMachineRunScheduledMessages,
  canMachineRunSchedules,
  canUserRunScheduleOnMachine,
  formatCloudMachineLastError,
  formatCloudMachineShapeCompactLabel,
  formatCloudMachineShapeLabel,
  isCloudMachineWakeable,
  isReadyCloudMachineLifecycle,
  machineSupportsManagedCloudSchedules,
  mapCloudMachineOperationError,
  mapCloudMachineRedemptionError,
  resolveCloudMachineDisplayState,
} from '../src/lib/cloud-machines';
import {
  CLOUD_MACHINE_PENDING_ALARM_STORAGE_KEY,
  createCloudMachineScheduleAlarmCoordinator,
  getCloudMachinePendingAlarmStorageKey,
} from '../src/hooks/use-cloud-machine-schedule-alarms';
import { isLocalProjectMachineOffline } from '../src/lib/chat-landing-git-state';
import { buildVisibleMachineIndex } from '../src/lib/visible-machine-index';
import {
  CLOUD_MACHINE_WAKE_COOLDOWN_MS,
  CLOUD_MACHINE_WAKE_TIMEOUT_MS,
  createCloudMachineWakeCoordinator,
} from '../src/hooks/use-ensure-cloud-machine-awake';
import { resolveSessionStatusStripState } from '../src/components/sessions/session-status-strip';

const t = ((_key: string, defaultValueOrOptions?: unknown, maybeOptions?: unknown) => {
  const template =
    typeof defaultValueOrOptions === 'string'
      ? defaultValueOrOptions
      : typeof maybeOptions === 'string'
        ? maybeOptions
        : _key;
  const vars =
    typeof defaultValueOrOptions === 'object' && defaultValueOrOptions !== null
      ? (defaultValueOrOptions as Record<string, unknown>)
      : typeof maybeOptions === 'object' && maybeOptions !== null
        ? (maybeOptions as Record<string, unknown>)
        : undefined;
  if (!vars) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (_m, name) => String(vars[name] ?? ''));
}) as unknown as typeof i18next.t;

function makeCloudMachine(
  overrides: Partial<CloudMachineSummary> & { lodyMachineId: string }
): CloudMachineSummary {
  return {
    id: `cm-${overrides.lodyMachineId}`,
    workspaceId: 'ws-1',
    displayName: 'Lody Cloud Machine',
    shape: 'm-4',
    appliedShape: 'm-4',
    lifecycleState: 'ready',
    powerState: 'asleep',
    region: 'iad',
    lastWokenAt: null,
    lastError: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

describe('cloudMachines contract and error-code mapping', () => {
  it('registers all cloudMachines operations under cloudAccount capability and matching Convex names', () => {
    const entries = [
      [
        cloudOperations.cloudMachines.getWorkspaceAccess,
        cloudApi.cloudMachines.getWorkspaceAccess,
        'cloudMachines:getWorkspaceAccess',
      ],
      [
        cloudOperations.cloudMachines.listReadyForWorkspace,
        cloudApi.cloudMachines.listReadyForWorkspace,
        'cloudMachines:listReadyForWorkspace',
      ],
      [
        cloudOperations.cloudMachines.redeemAccessSignature,
        cloudApi.cloudMachines.redeemAccessSignature,
        'cloudMachines:redeemAccessSignature',
      ],
      [
        cloudOperations.cloudMachines.provision,
        cloudApi.cloudMachines.provision,
        'cloudMachines:provision',
      ],
      [
        cloudOperations.cloudMachines.ensureAwake,
        cloudApi.cloudMachines.ensureAwake,
        'cloudMachines:ensureAwake',
      ],
      [
        cloudOperations.cloudMachines.updateSpec,
        cloudApi.cloudMachines.updateSpec,
        'cloudMachines:updateSpec',
      ],
      [cloudOperations.cloudMachines.sleep, cloudApi.cloudMachines.sleep, 'cloudMachines:sleep'],
      [cloudOperations.cloudMachines.remove, cloudApi.cloudMachines.remove, 'cloudMachines:remove'],
      [
        cloudOperations.cloudMachines.upsertScheduleAlarm,
        cloudApi.cloudMachines.upsertScheduleAlarm,
        'cloudMachines:upsertScheduleAlarm',
      ],
      [
        cloudOperations.cloudMachines.deleteScheduleAlarm,
        cloudApi.cloudMachines.deleteScheduleAlarm,
        'cloudMachines:deleteScheduleAlarm',
      ],
    ] as const;

    for (const [descriptor, ref, expectedName] of entries) {
      expect(descriptor.capability).toBe('cloudAccount');
      expect(descriptor.name).toBe(expectedName);
      expect(getFunctionName(ref)).toBe(expectedName);
    }
  });

  it('maps every redemption ConvexError.data.code to a distinct user-friendly message', () => {
    const codes: CloudMachineRedemptionErrorCode[] = [
      'e2ee_workspace_unsupported',
      'rate_limited',
      'invalid_signature_format',
      'invalid_signature',
      'signature_expired',
      'signature_workspace_mismatch',
      'workspace_not_whitelisted',
      'grant_revoked',
      'signature_nonce_mismatch',
      'signing_not_configured',
    ];

    const fallback = mapCloudMachineRedemptionError(new Error('opaque'), t);
    const seen = new Set<string>();
    for (const code of codes) {
      const error = Object.assign(new Error('ConvexError'), {
        name: 'ConvexError',
        data: { code },
        [Symbol.for('ConvexError')]: true,
      });
      const message = mapCloudMachineRedemptionError(error, t);
      expect(message).not.toBe(fallback);
      expect(message.length).toBeGreaterThan(0);
      expect(seen.has(message)).toBe(false);
      seen.add(message);
    }
  });

  it('does not leak raw Convex server error prefixes on operation failures', () => {
    const rawConvexError = new Error('[CONVEX A(cloudMachines:provision)] Server Error');
    expect(mapCloudMachineOperationError(rawConvexError, 'Provision failed', t)).toBe(
      'Provision failed'
    );
    expect(formatCloudMachineShapeLabel('m-4', t)).toBe('4 vCPU · 8 GB');
    expect(formatCloudMachineShapeLabel('m-8', t)).toBe('8 vCPU · 16 GB');
    expect(formatCloudMachineShapeLabel('b-16', t)).toBe('16 vCPU · 32 GB');
    expect(formatCloudMachineShapeCompactLabel('m-4', t)).toBe('4C · 8G');
    expect(formatCloudMachineShapeCompactLabel('m-8', t)).toBe('8C · 16G');
    expect(formatCloudMachineShapeCompactLabel('b-16', t)).toBe('16C · 32G');
  });

  it('decodes neutral region payloads and defaults missing region safely', () => {
    const payload = [
      {
        id: 'cm-1',
        workspaceId: 'ws-1',
        lodyMachineId: 'cloud-1',
        displayName: 'Cloud Box',
        shape: 'm-4',
        appliedShape: 'm-4',
        lifecycleState: 'ready',
        powerState: 'asleep',
        lastWokenAt: null,
        lastError: null,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 'cm-2',
        workspaceId: 'ws-1',
        lodyMachineId: 'cloud-2',
        displayName: 'Cloud Box 2',
        shape: 'm-8',
        appliedShape: 'm-8',
        lifecycleState: 'ready',
        powerState: 'awake',
        region: 'sjc',
        lastWokenAt: 100,
        lastError: null,
        createdAt: 2,
        updatedAt: 2,
        legacyProvider: 'internal-infra',
      },
    ];
    const parsedListResult = cloudOperations.cloudMachines.listReadyForWorkspace.decode!(payload);
    expect(parsedListResult.ok).toBe(true);
    const parsedList = parsedListResult.ok ? parsedListResult.data : [];
    expect(parsedList[0]).toMatchObject({ region: '', lodyMachineId: 'cloud-1' });
    expect(parsedList[1]).toMatchObject({ region: 'sjc', lodyMachineId: 'cloud-2' });
    expect('legacyProvider' in (parsedList[1] ?? {})).toBe(false);

    const parsedAccessResult = cloudOperations.cloudMachines.getWorkspaceAccess.decode!({
      workspaceId: 'ws-1',
      supported: true,
      status: 'active',
      maxMachines: 1,
      activeMachineCount: 1,
      defaultShape: 'm-4',
      allowedShapes: ['m-4', 'm-8'],
      region: 'fra',
      activatedAt: 10,
      legacyRegion: 'legacy-fra',
      internalBackendTag: 'vendor-secret',
    });
    expect(parsedAccessResult.ok).toBe(true);
    const parsedAccess = parsedAccessResult.ok ? parsedAccessResult.data : null;
    expect(parsedAccess).toMatchObject({
      status: 'active',
      region: 'fra',
    });
    expect(parsedAccess && 'legacyRegion' in parsedAccess).toBe(false);
    expect(parsedAccess && 'internalBackendTag' in parsedAccess).toBe(false);

    expect(formatCloudMachineLastError('Internal provider sandbox timeout 502', t)).toBe(
      'Cloud machine encountered an error. Try waking it again, or remove and recreate it.'
    );
    expect(formatCloudMachineLastError(null, t)).toBeUndefined();
  });
});

describe('buildVisibleMachineIndex cloud synthesis', () => {
  it('synthesizes minimal MachineViewMeta with hostType cloud when Convex rows exist before Loro MachineMeta arrives', () => {
    const cloudId = 'cloud-1' as MachineId;
    const index = buildVisibleMachineIndex({
      rawMachines: new Map<MachineId, MachineViewMeta>(),
      convexAccessRows: [
        {
          machineId: cloudId,
          ownerUserId: 'user-1',
          sharedWithTeam: true,
          updatedAt: 100,
        },
      ],
      currentUserId: 'user-2',
      isLoading: false,
      cloudMachines: [
        makeCloudMachine({
          lodyMachineId: cloudId,
          displayName: 'Team Cloud Box',
          lifecycleState: 'ready',
        }),
      ],
    });

    const synthesized = index.machines.get(cloudId);
    expect(synthesized).toMatchObject({
      id: cloudId,
      name: 'Team Cloud Box',
      ownerUserId: 'user-1',
      hostType: 'cloud',
    });
  });
});

describe('createCloudMachineWakeCoordinator', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('debounces concurrent calls, enforces per-machine cooldown, and clears waking state on timeout or real online', async () => {
    vi.useFakeTimers();
    let nowMs = 1_000;
    const coordinator = createCloudMachineWakeCoordinator({ now: () => nowMs });
    const machineId = 'cloud-1' as MachineId;
    const waking = new Set<MachineId>();
    const wakeRequests: string[] = [];

    let resolveWake!: () => void;
    const makeRequest = () =>
      new Promise<void>((resolve) => {
        wakeRequests.push(`${nowMs}`);
        resolveWake = resolve;
      });

    const first = coordinator.ensureAwake({
      workspaceId: 'ws-1',
      machineId,
      isReadyCloudMachine: true,
      isRealOnline: false,
      requestEnsureAwake: makeRequest,
      onMarkWaking: (id) => waking.add(id),
      onClearWaking: (id) => waking.delete(id),
    });
    const concurrent = coordinator.ensureAwake({
      workspaceId: 'ws-1',
      machineId,
      isReadyCloudMachine: true,
      isRealOnline: false,
      requestEnsureAwake: makeRequest,
      onMarkWaking: (id) => waking.add(id),
      onClearWaking: (id) => waking.delete(id),
    });

    expect(waking.has(machineId)).toBe(true);
    expect(wakeRequests).toHaveLength(1);
    resolveWake();
    await Promise.all([first, concurrent]);

    nowMs += CLOUD_MACHINE_WAKE_COOLDOWN_MS - 1;
    await coordinator.ensureAwake({
      workspaceId: 'ws-1',
      machineId,
      isReadyCloudMachine: true,
      isRealOnline: false,
      requestEnsureAwake: async () => {
        wakeRequests.push(`${nowMs}`);
      },
      onMarkWaking: (id) => waking.add(id),
      onClearWaking: (id) => waking.delete(id),
    });
    expect(wakeRequests).toHaveLength(1);

    nowMs += 2;
    await coordinator.ensureAwake({
      workspaceId: 'ws-1',
      machineId,
      isReadyCloudMachine: true,
      isRealOnline: false,
      requestEnsureAwake: async () => {
        wakeRequests.push(`${nowMs}`);
      },
      onMarkWaking: (id) => waking.add(id),
      onClearWaking: (id) => waking.delete(id),
    });
    expect(wakeRequests).toHaveLength(2);
    expect(waking.has(machineId)).toBe(true);

    vi.advanceTimersByTime(CLOUD_MACHINE_WAKE_TIMEOUT_MS);
    expect(waking.has(machineId)).toBe(false);

    waking.add(machineId);
    nowMs += CLOUD_MACHINE_WAKE_COOLDOWN_MS + 1;
    await coordinator.ensureAwake({
      workspaceId: 'ws-1',
      machineId,
      isReadyCloudMachine: true,
      isRealOnline: true,
      requestEnsureAwake: async () => {
        wakeRequests.push(`${nowMs}`);
      },
      onMarkWaking: (id) => waking.add(id),
      onClearWaking: (id) => waking.delete(id),
    });
    expect(wakeRequests).toHaveLength(2);
    expect(waking.has(machineId)).toBe(false);
  });

  it('overrides stale realOnline heartbeats when powerState is asleep/stopping or force=true, and propagates manual errors', async () => {
    let nowMs = 10_000;
    const coordinator = createCloudMachineWakeCoordinator({ now: () => nowMs });
    const machineId = 'cloud-stale' as MachineId;
    const waking = new Set<MachineId>();
    const wakeRequests: string[] = [];

    await coordinator.ensureAwake({
      workspaceId: 'ws-1',
      machineId,
      isReadyCloudMachine: true,
      powerState: 'asleep',
      isRealOnline: true,
      requestEnsureAwake: async () => {
        wakeRequests.push('asleep-override');
      },
      onMarkWaking: (id) => waking.add(id),
      onClearWaking: (id) => waking.delete(id),
    });
    expect(wakeRequests).toEqual(['asleep-override']);

    nowMs += CLOUD_MACHINE_WAKE_COOLDOWN_MS + 1;
    await coordinator.ensureAwake({
      workspaceId: 'ws-1',
      machineId,
      isReadyCloudMachine: true,
      powerState: 'stopping',
      isRealOnline: true,
      requestEnsureAwake: async () => {
        wakeRequests.push('stopping-override');
      },
      onMarkWaking: (id) => waking.add(id),
      onClearWaking: (id) => waking.delete(id),
    });
    expect(wakeRequests).toEqual(['asleep-override', 'stopping-override']);

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    nowMs += CLOUD_MACHINE_WAKE_COOLDOWN_MS + 1;
    await expect(
      coordinator.ensureAwake({
        workspaceId: 'ws-1',
        machineId,
        isReadyCloudMachine: true,
        powerState: 'asleep',
        isRealOnline: false,
        requestEnsureAwake: async () => {
          throw new Error('auto wake unavailable');
        },
        onMarkWaking: (id) => waking.add(id),
        onClearWaking: (id) => waking.delete(id),
      })
    ).resolves.toBeUndefined();
    expect(waking.has(machineId)).toBe(false);
    warnSpy.mockRestore();

    await expect(
      coordinator.ensureAwake({
        workspaceId: 'ws-1',
        machineId,
        isReadyCloudMachine: true,
        powerState: 'awake',
        isRealOnline: true,
        force: true,
        requestEnsureAwake: async () => {
          throw new Error('backend wake failed');
        },
        onMarkWaking: (id) => waking.add(id),
        onClearWaking: (id) => waking.delete(id),
      })
    ).rejects.toThrow('backend wake failed');
    expect(waking.has(machineId)).toBe(false);
  });

  it('wakes on reason=send despite stale heartbeat, resets cooldown on sleep transition, and separates wakeable vs selectable lifecycles', async () => {
    let nowMs = 20_000;
    const coordinator = createCloudMachineWakeCoordinator({ now: () => nowMs });
    const machineId = 'cloud-send' as MachineId;
    const waking = new Set<MachineId>();
    const wakeRequests: string[] = [];

    expect(isReadyCloudMachineLifecycle('ready')).toBe(true);
    expect(isReadyCloudMachineLifecycle('updating_spec')).toBe(true);
    expect(
      isCloudMachineWakeable(
        makeCloudMachine({ lodyMachineId: machineId, lifecycleState: 'ready' })
      )
    ).toBe(true);
    expect(
      isCloudMachineWakeable(
        makeCloudMachine({ lodyMachineId: machineId, lifecycleState: 'updating_spec' })
      )
    ).toBe(false);

    await coordinator.ensureAwake({
      workspaceId: 'ws-1',
      machineId,
      isReadyCloudMachine: true,
      powerState: 'awake',
      isRealOnline: true,
      reason: 'intent',
      requestEnsureAwake: async () => {
        wakeRequests.push('intent');
      },
      onMarkWaking: (id) => waking.add(id),
      onClearWaking: (id) => waking.delete(id),
    });
    expect(wakeRequests).toEqual([]);

    await coordinator.ensureAwake({
      workspaceId: 'ws-1',
      machineId,
      isReadyCloudMachine: true,
      powerState: 'awake',
      isRealOnline: true,
      reason: 'send',
      requestEnsureAwake: async () => {
        wakeRequests.push('send-1');
      },
      onMarkWaking: (id) => waking.add(id),
      onClearWaking: (id) => waking.delete(id),
    });
    expect(wakeRequests).toEqual(['send-1']);

    nowMs += 1_000;
    await coordinator.ensureAwake({
      workspaceId: 'ws-1',
      machineId,
      isReadyCloudMachine: true,
      powerState: 'awake',
      isRealOnline: true,
      reason: 'send',
      requestEnsureAwake: async () => {
        wakeRequests.push('send-suppressed-by-cooldown');
      },
      onMarkWaking: (id) => waking.add(id),
      onClearWaking: (id) => waking.delete(id),
    });
    expect(wakeRequests).toEqual(['send-1']);

    coordinator.notePowerState('ws-1', machineId, 'asleep');
    nowMs += 100;
    await coordinator.ensureAwake({
      workspaceId: 'ws-1',
      machineId,
      isReadyCloudMachine: true,
      powerState: 'asleep',
      isRealOnline: true,
      reason: 'send',
      requestEnsureAwake: async () => {
        wakeRequests.push('send-after-sleep-reset');
      },
      onMarkWaking: (id) => waking.add(id),
      onClearWaking: (id) => waking.delete(id),
    });
    expect(wakeRequests).toEqual(['send-1', 'send-after-sleep-reset']);

    await coordinator.ensureAwake({
      workspaceId: 'ws-1',
      machineId,
      isReadyCloudMachine: false,
      lifecycleState: 'updating_spec',
      powerState: 'asleep',
      isRealOnline: false,
      reason: 'send',
      requestEnsureAwake: async () => {
        wakeRequests.push('unexpected-during-updating-spec');
      },
      onMarkWaking: (id) => waking.add(id),
      onClearWaking: (id) => waking.delete(id),
    });
    expect(wakeRequests).toEqual(['send-1', 'send-after-sleep-reset']);
    expect(
      coordinator.consumePendingSendWakes(
        'ws-1',
        new Map([
          [
            machineId,
            makeCloudMachine({ lodyMachineId: machineId, lifecycleState: 'updating_spec' }),
          ],
        ])
      )
    ).toEqual([]);
    expect(
      coordinator.consumePendingSendWakes(
        'ws-1',
        new Map([
          [machineId, makeCloudMachine({ lodyMachineId: machineId, lifecycleState: 'ready' })],
        ])
      )
    ).toEqual([machineId]);
    expect(
      coordinator.consumePendingSendWakes(
        'ws-1',
        new Map([
          [machineId, makeCloudMachine({ lodyMachineId: machineId, lifecycleState: 'ready' })],
        ])
      )
    ).toEqual([]);

    await coordinator.ensureAwake({
      workspaceId: 'ws-1',
      machineId,
      isReadyCloudMachine: false,
      lifecycleState: 'updating_spec',
      powerState: 'asleep',
      isRealOnline: false,
      reason: 'send',
      requestEnsureAwake: async () => {},
      onMarkWaking: (id) => waking.add(id),
      onClearWaking: (id) => waking.delete(id),
    });
    expect(coordinator.consumePendingSendWakes('ws-1', new Map())).toEqual([]);
  });

  it('preserves failure cooldown for automatic wakes and prevents stale failures from clearing a newer waking hint', async () => {
    vi.useFakeTimers();
    let nowMs = 50_000;
    const coordinator = createCloudMachineWakeCoordinator({ now: () => nowMs });
    const machineId = 'cloud-fail-cooldown' as MachineId;
    const waking = new Set<MachineId>();
    const wakeRequests: string[] = [];
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await coordinator.ensureAwake({
        workspaceId: 'ws-1',
        machineId,
        isReadyCloudMachine: true,
        powerState: 'asleep',
        isRealOnline: false,
        reason: 'send',
        requestEnsureAwake: async () => {
          wakeRequests.push('send-fail-1');
          throw new Error('temporary wake error');
        },
        onMarkWaking: (id) => waking.add(id),
        onClearWaking: (id) => waking.delete(id),
      });
      expect(wakeRequests).toEqual(['send-fail-1']);
      expect(waking.has(machineId)).toBe(false);

      nowMs += 1;
      await coordinator.ensureAwake({
        workspaceId: 'ws-1',
        machineId,
        isReadyCloudMachine: true,
        powerState: 'asleep',
        isRealOnline: false,
        reason: 'send',
        requestEnsureAwake: async () => {
          wakeRequests.push('suppressed-during-cooldown');
        },
        onMarkWaking: (id) => waking.add(id),
        onClearWaking: (id) => waking.delete(id),
      });
      expect(wakeRequests).toEqual(['send-fail-1']);

      nowMs += CLOUD_MACHINE_WAKE_COOLDOWN_MS;
      vi.advanceTimersByTime(CLOUD_MACHINE_WAKE_COOLDOWN_MS);
      let rejectFirst!: (error: Error) => void;
      const firstInFlight = coordinator.ensureAwake({
        workspaceId: 'ws-1',
        machineId,
        isReadyCloudMachine: true,
        powerState: 'asleep',
        isRealOnline: false,
        reason: 'send',
        requestEnsureAwake: () =>
          new Promise<void>((_resolve, reject) => {
            wakeRequests.push('stale-request');
            rejectFirst = reject;
          }),
        onMarkWaking: (id) => waking.add(id),
        onClearWaking: (id) => waking.delete(id),
      });
      expect(wakeRequests).toEqual(['send-fail-1', 'stale-request']);
      expect(waking.has(machineId)).toBe(true);

      await coordinator.ensureAwake({
        workspaceId: 'ws-1',
        machineId,
        isReadyCloudMachine: false,
        lifecycleState: 'updating_spec',
        powerState: 'asleep',
        isRealOnline: false,
        reason: 'send',
        requestEnsureAwake: async () => {},
        onMarkWaking: (id) => waking.add(id),
        onClearWaking: (id) => waking.delete(id),
      });
      let resolveSecond!: () => void;
      const secondInFlight = coordinator.ensureAwake({
        workspaceId: 'ws-1',
        machineId,
        isReadyCloudMachine: true,
        lifecycleState: 'ready',
        powerState: 'asleep',
        isRealOnline: false,
        reason: 'send',
        requestEnsureAwake: () =>
          new Promise<void>((resolve) => {
            wakeRequests.push('fresh-request');
            resolveSecond = resolve;
          }),
        onMarkWaking: (id) => waking.add(id),
        onClearWaking: (id) => waking.delete(id),
      });
      expect(waking.has(machineId)).toBe(true);

      rejectFirst(new Error('stale failure'));
      await firstInFlight;
      expect(waking.has(machineId)).toBe(true);

      resolveSecond();
      await secondInFlight;
      coordinator.reset();
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe('Home branch RPC real heartbeat gating', () => {
  it('gates isLocalProjectMachineOffline on realOnlineMachineIdsAtom rather than always-online display union', () => {
    const store = createStore();
    const now = getServerNow();
    const cloudId = 'cloud-branch-1' as MachineId;
    const instanceId = 'inst-branch-1' as LodyPresenceInstanceId;
    store.set(setWorkspaceCloudMachinesAtom, {
      workspaceId: 'ws-1',
      machines: [
        makeCloudMachine({
          lodyMachineId: cloudId,
          lifecycleState: 'ready',
          powerState: 'asleep',
        }),
      ],
    });
    store.set(setLodyPresenceStatesAtom, {});

    expect(store.get(onlineMachineIdsAtom).has(cloudId)).toBe(true);
    expect(
      isLocalProjectMachineOffline({
        projectMachineId: cloudId,
        visibleLocalMachineId: null,
        targetMachine: {
          id: cloudId,
          name: 'Cloud',
          cliVersion: '0.1.0',
          os: 'linux',
          sessions: [],
          raceLimits: {},
          hostType: 'cloud',
        },
        presenceSynced: true,
        isMachineOnline: (id) => store.get(realOnlineMachineIdsAtom).has(id),
      })
    ).toBe(true);

    store.set(setLodyPresenceStatesAtom, {
      [getLodyMachinePresenceKey(cloudId, instanceId)]: {
        kind: 'machine',
        machineId: cloudId,
        instanceId,
        updatedAt: now,
      },
    });
    expect(
      isLocalProjectMachineOffline({
        projectMachineId: cloudId,
        visibleLocalMachineId: null,
        targetMachine: {
          id: cloudId,
          name: 'Cloud',
          cliVersion: '0.1.0',
          os: 'linux',
          sessions: [],
          raceLimits: {},
          hostType: 'cloud',
        },
        presenceSynced: true,
        isMachineOnline: (id) => store.get(realOnlineMachineIdsAtom).has(id),
      })
    ).toBe(false);
  });
});

describe('resolveCloudMachineDisplayState and status strip sleeping state', () => {
  it('resolves error, updating_spec, waking, stopping, asleep, and awake distinctly', () => {
    expect(
      resolveCloudMachineDisplayState({
        cloudMachine: { lifecycleState: 'error', powerState: 'asleep' },
        isRealOnline: true,
        isWaking: true,
      })
    ).toBe('error');
    expect(
      resolveCloudMachineDisplayState({
        cloudMachine: { lifecycleState: 'updating_spec', powerState: 'asleep' },
        isRealOnline: false,
        isWaking: false,
      })
    ).toBe('updating_spec');
    expect(
      resolveCloudMachineDisplayState({
        cloudMachine: { lifecycleState: 'ready', powerState: 'asleep' },
        isRealOnline: true,
        isWaking: true,
      })
    ).toBe('waking');
    expect(
      resolveCloudMachineDisplayState({
        cloudMachine: { lifecycleState: 'ready', powerState: 'stopping' },
        isRealOnline: true,
        isWaking: false,
      })
    ).toBe('stopping');
    expect(
      resolveCloudMachineDisplayState({
        cloudMachine: { lifecycleState: 'ready', powerState: 'asleep' },
        isRealOnline: true,
        isWaking: false,
      })
    ).toBe('asleep');
    expect(
      resolveCloudMachineDisplayState({
        cloudMachine: { lifecycleState: 'ready', powerState: 'awake' },
        isRealOnline: false,
        isWaking: false,
      })
    ).toBe('asleep');
    expect(
      resolveCloudMachineDisplayState({
        cloudMachine: { lifecycleState: 'ready', powerState: 'awake' },
        isRealOnline: false,
        isWaking: true,
      })
    ).toBe('waking');
    expect(
      resolveCloudMachineDisplayState({
        cloudMachine: { lifecycleState: 'ready', powerState: 'awake' },
        isRealOnline: true,
        isWaking: false,
      })
    ).toBe('awake');
  });

  it('allows ready hosted cloud machines for schedules in standard workspaces only', () => {
    const cloudId = 'cloud-svc-1' as MachineId;
    const cloudMachinesById = new Map([[cloudId, makeCloudMachine({ lodyMachineId: cloudId })]]);
    expect(
      canUserRunScheduleOnMachine({
        machine: { id: cloudId, ownerUserId: 'svc_ws_ws-1' },
        userId: 'user-member',
        cloudMachinesById,
      })
    ).toBe(true);
    expect(
      canUserRunScheduleOnMachine({
        machine: { id: cloudId, ownerUserId: 'svc_ws_ws-1' },
        userId: 'user-member',
        cloudMachinesById,
        isE2eeWorkspace: true,
      })
    ).toBe(false);
    expect(
      canUserRunScheduleOnMachine({
        machine: { id: 'teammate-local', ownerUserId: 'teammate-1' },
        userId: 'user-member',
        cloudMachinesById,
      })
    ).toBe(false);
    const errorCloudId = 'cloud-err' as MachineId;
    const errorMap = new Map([
      [errorCloudId, makeCloudMachine({ lodyMachineId: errorCloudId, lifecycleState: 'error' })],
    ]);
    expect(
      canUserRunScheduleOnMachine({
        machine: { id: errorCloudId, ownerUserId: 'svc_ws_ws-1' },
        userId: 'user-member',
        cloudMachinesById: errorMap,
      })
    ).toBe(false);

    const legacyCloudMachine = {
      id: cloudId,
      protocolCapabilities: CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
    };
    const capableCloudMachine = {
      id: cloudId,
      protocolCapabilities: {
        ...CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
        managedCloudSchedules: 1,
      },
    };
    const privateMachine = {
      id: 'private-mac' as MachineId,
      protocolCapabilities: CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
    };

    expect(machineSupportsManagedCloudSchedules(legacyCloudMachine)).toBe(false);
    expect(machineSupportsManagedCloudSchedules(capableCloudMachine)).toBe(true);
    expect(canMachineRunSchedules({ machine: legacyCloudMachine, cloudMachinesById })).toBe(false);
    expect(canMachineRunScheduledMessages({ machine: legacyCloudMachine, cloudMachinesById })).toBe(
      false
    );
    expect(canMachineRunSchedules({ machine: capableCloudMachine, cloudMachinesById })).toBe(true);
    expect(
      canMachineRunScheduledMessages({ machine: capableCloudMachine, cloudMachinesById })
    ).toBe(true);
    expect(canMachineRunSchedules({ machine: privateMachine, cloudMachinesById })).toBe(true);
    expect(canMachineRunScheduledMessages({ machine: privateMachine, cloudMachinesById })).toBe(
      true
    );
  });

  it('surfaces cloud-machine-waking and cloud-machine-sleeping without overriding offline or removed', () => {
    expect(
      resolveSessionStatusStripState({
        browserOnline: true,
        presenceAvailable: true,
        machineRemoved: false,
        machineOnlineStatus: 'online',
        cloudMachineWaking: true,
        cloudMachineSleeping: true,
        machineName: 'Lody Cloud Machine',
      })
    ).toEqual({
      kind: 'cloud-machine-waking',
      machineName: 'Lody Cloud Machine',
    });

    expect(
      resolveSessionStatusStripState({
        browserOnline: true,
        presenceAvailable: true,
        machineRemoved: false,
        machineOnlineStatus: 'online',
        cloudMachineWaking: false,
        cloudMachineSleeping: true,
        machineName: 'Lody Cloud Machine',
      })
    ).toEqual({
      kind: 'cloud-machine-sleeping',
      machineName: 'Lody Cloud Machine',
    });

    expect(
      resolveSessionStatusStripState({
        browserOnline: false,
        presenceAvailable: true,
        machineRemoved: false,
        machineOnlineStatus: 'online',
        cloudMachineWaking: true,
        machineName: 'Lody Cloud Machine',
      })
    ).toEqual({ kind: 'browser-offline' });

    expect(
      resolveSessionStatusStripState({
        browserOnline: true,
        presenceAvailable: true,
        machineRemoved: true,
        machineOnlineStatus: 'online',
        cloudMachineWaking: true,
        machineName: 'Lody Cloud Machine',
      })
    ).toEqual({ kind: 'machine-removed' });
  });
});

describe('createCloudMachineScheduleAlarmCoordinator', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('queues syncs while catalog is loading and flushes once loaded, retrying transient errors with bounded backoff', async () => {
    vi.useFakeTimers();
    let nowMs = 1_000;
    let catalogLoaded = false;
    const knownCloudMachines = new Set(['cloud-1']);
    const upserts: Array<{ scheduleId: string; enabled: boolean }> = [];
    let failCount = 1;

    const coordinator = createCloudMachineScheduleAlarmCoordinator({
      now: () => nowMs,
      retryDelaysMs: [500, 1_500],
      getCurrentUserId: () => 'user-1',
    });
    const ctx = {
      getCurrentUserId: () => 'user-1',
      isEncryptedWorkspace: () => false,
      isCatalogLoadedForWorkspace: () => catalogLoaded,
      isCloudMachine: (_ws: string, id: string) => knownCloudMachines.has(id),
      dispatchUpsert: async (op: { scheduleId: string; enabled: boolean }) => {
        if (failCount > 0) {
          failCount -= 1;
          throw new Error('network glitch');
        }
        upserts.push({ scheduleId: op.scheduleId, enabled: op.enabled });
        return { synced: true as const, nextWakeAt: nowMs + 60_000 };
      },
      dispatchDelete: async () => ({ deleted: true }),
    };

    await coordinator.enqueue(
      {
        kind: 'upsert',
        userId: 'user-1',
        workspaceId: 'ws-1',
        lodyMachineId: 'cloud-1',
        scheduleId: 'sched-1',
        enabled: true,
        trigger: { kind: 'interval', everyMs: 3_600_000, anchorAt: '2026-12-05T00:00:00.000Z' },
        activeFrom: nowMs,
      },
      ctx
    );
    expect(upserts).toHaveLength(0);
    expect(coordinator.getSnapshot().pending).toHaveLength(1);

    catalogLoaded = true;
    await coordinator.flush(ctx);
    expect(upserts).toHaveLength(0);
    expect(coordinator.getSnapshot().pending[0]?.attempt).toBe(1);

    nowMs += 500;
    await vi.advanceTimersByTimeAsync(500);
    expect(upserts).toEqual([{ scheduleId: 'sched-1', enabled: true }]);
    expect(coordinator.getSnapshot().pending).toHaveLength(0);
    coordinator.dispose();
  });

  it('stops on synced: false without infinite retry, retains awaiting-reconnect entries across 4 bounded retries, persists per user, and delivers attempt #5 on online recovery', async () => {
    vi.useFakeTimers();
    let nowMs = 5_000;
    let mode: 'not_cloud' | 'throw' | 'succeed' = 'not_cloud';
    let attemptCalls = 0;
    let activeUser = 'user-1';
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const backing = new Map<string, string>();
    const storage = {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => {
        backing.set(key, value);
      },
      removeItem: (key: string) => {
        backing.delete(key);
      },
    };

    const coordinator = createCloudMachineScheduleAlarmCoordinator({
      now: () => nowMs,
      retryDelaysMs: [100, 200, 400],
      storage,
      getCurrentUserId: () => activeUser,
    });
    const ctx = {
      getCurrentUserId: () => activeUser,
      isEncryptedWorkspace: (ws: string) => ws === 'ws-e2ee',
      isCatalogLoadedForWorkspace: () => true,
      isCloudMachine: () => true,
      dispatchUpsert: async () => {
        attemptCalls += 1;
        if (mode === 'not_cloud') {
          return { synced: false as const };
        }
        if (mode === 'throw') {
          throw new Error('server 503');
        }
        return { synced: true as const, nextWakeAt: nowMs + 60_000 };
      },
      dispatchDelete: async () => {
        if (mode === 'throw') {
          throw new Error('offline delete');
        }
        return { deleted: true };
      },
    };

    await coordinator.enqueue(
      {
        kind: 'upsert',
        userId: 'user-1',
        workspaceId: 'ws-e2ee',
        lodyMachineId: 'cloud-1',
        scheduleId: 'sched-e2ee',
        enabled: true,
        trigger: { kind: 'manual' },
        activeFrom: nowMs,
      },
      ctx
    );
    expect(coordinator.getSnapshot().pending).toHaveLength(0);
    expect(backing.size).toBe(0);

    await coordinator.enqueue(
      {
        kind: 'upsert',
        userId: 'user-1',
        workspaceId: 'ws-1',
        lodyMachineId: 'cloud-1',
        scheduleId: 'sched-not-cloud',
        enabled: true,
        trigger: { kind: 'manual' },
        activeFrom: nowMs,
      },
      ctx
    );
    expect(coordinator.getSnapshot().pending).toHaveLength(0);
    expect(coordinator.getSnapshot().lastFailure?.reason).toBe('not_cloud_machine');
    expect(backing.has(getCloudMachinePendingAlarmStorageKey('user-1'))).toBe(false);

    attemptCalls = 0;
    mode = 'throw';
    await coordinator.enqueue(
      {
        kind: 'upsert',
        userId: 'user-1',
        workspaceId: 'ws-1',
        lodyMachineId: 'cloud-1',
        scheduleId: 'sched-fail',
        enabled: true,
        trigger: { kind: 'manual' },
        activeFrom: nowMs,
      },
      ctx
    );
    expect(attemptCalls).toBe(1);
    expect(coordinator.getSnapshot().pending).toHaveLength(1);

    for (const delay of [100, 200, 400]) {
      nowMs += delay;
      await vi.advanceTimersByTimeAsync(delay);
    }
    expect(attemptCalls).toBe(4);
    expect(coordinator.getSnapshot().lastFailure?.reason).toBe('max_retries_exceeded');
    expect(coordinator.getSnapshot().pending).toHaveLength(1);
    expect(coordinator.getSnapshot().pending[0]?.awaitingReconnect).toBe(true);
    expect(backing.get(getCloudMachinePendingAlarmStorageKey('user-1'))).toContain('sched-fail');

    nowMs += 60_000;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(attemptCalls).toBe(4);

    mode = 'succeed';
    coordinator.resetBackoffForOnlineRecovery(ctx);
    await vi.waitFor(() => expect(attemptCalls).toBe(5));
    expect(coordinator.getSnapshot().pending).toHaveLength(0);
    expect(backing.has(getCloudMachinePendingAlarmStorageKey('user-1'))).toBe(false);

    mode = 'throw';
    await coordinator.enqueue(
      {
        kind: 'delete',
        userId: 'user-1',
        workspaceId: 'ws-reload',
        lodyMachineId: 'cloud-1',
        scheduleId: 'sched-reload',
      },
      ctx
    );
    coordinator.dispose();

    const reloadedWrongUser = createCloudMachineScheduleAlarmCoordinator({
      now: () => nowMs,
      storage,
      getCurrentUserId: () => 'user-2',
    });
    expect(reloadedWrongUser.getSnapshot().pending).toHaveLength(0);
    const wrongUserDeleted: string[] = [];
    await reloadedWrongUser.flush({
      getCurrentUserId: () => 'user-2',
      isEncryptedWorkspace: () => false,
      isCatalogLoadedForWorkspace: () => true,
      isCloudMachine: () => true,
      dispatchUpsert: async () => ({ synced: true, nextWakeAt: null }),
      dispatchDelete: async (op) => {
        wrongUserDeleted.push(op.scheduleId);
        return { deleted: true };
      },
    });
    expect(wrongUserDeleted).toEqual([]);
    reloadedWrongUser.dispose();

    const reloaded = createCloudMachineScheduleAlarmCoordinator({
      now: () => nowMs,
      storage,
      getCurrentUserId: () => 'user-1',
    });
    expect(reloaded.getSnapshot().pending.map((entry) => entry.scheduleId)).toEqual([
      'sched-reload',
    ]);
    let deletedAfterReload: string[] = [];
    await reloaded.flush({
      getCurrentUserId: () => 'user-1',
      isEncryptedWorkspace: () => false,
      isCatalogLoadedForWorkspace: (ws) => ws === 'ws-reload',
      isCloudMachine: () => true,
      dispatchUpsert: async () => ({ synced: true, nextWakeAt: null }),
      dispatchDelete: async (op) => {
        deletedAfterReload.push(op.scheduleId);
        return { deleted: true };
      },
    });
    expect(deletedAfterReload).toEqual(['sched-reload']);
    expect(reloaded.getSnapshot().pending).toHaveLength(0);
    expect(backing.has(getCloudMachinePendingAlarmStorageKey('user-1'))).toBe(false);

    const tab1 = createCloudMachineScheduleAlarmCoordinator({
      now: () => nowMs,
      storage,
      getCurrentUserId: () => 'user-1',
    });
    const tab2 = createCloudMachineScheduleAlarmCoordinator({
      now: () => nowMs,
      storage,
      getCurrentUserId: () => 'user-1',
    });
    const offlineCtx = {
      getCurrentUserId: () => 'user-1',
      isEncryptedWorkspace: () => false,
      isCatalogLoadedForWorkspace: () => false,
      isCloudMachine: () => true,
      dispatchUpsert: async () => ({ synced: true as const, nextWakeAt: null }),
      dispatchDelete: async () => ({ deleted: true }),
    };

    await tab1.enqueue(
      {
        kind: 'upsert',
        userId: 'user-1',
        workspaceId: 'ws-1',
        lodyMachineId: 'cloud-1',
        scheduleId: 'tab1-sched',
        enabled: true,
        trigger: { kind: 'manual' },
        activeFrom: nowMs,
      },
      offlineCtx
    );
    nowMs += 10;
    await tab2.enqueue(
      {
        kind: 'upsert',
        userId: 'user-1',
        workspaceId: 'ws-1',
        lodyMachineId: 'cloud-2',
        scheduleId: 'tab2-sched',
        enabled: false,
        trigger: { kind: 'manual' },
        activeFrom: nowMs,
      },
      offlineCtx
    );

    const mergedRaw = JSON.parse(
      backing.get(getCloudMachinePendingAlarmStorageKey('user-1')) ?? '[]'
    ) as Array<{ scheduleId: string; userId: string }>;
    expect(mergedRaw.map((entry) => entry.scheduleId).sort()).toEqual(['tab1-sched', 'tab2-sched']);
    expect(mergedRaw.every((entry) => entry.userId === 'user-1')).toBe(true);

    tab1.dispose();
    tab2.dispose();
    warnSpy.mockRestore();
    reloaded.dispose();
  });
});
