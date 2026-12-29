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
  buildCloudMachineDisplayInfo,
  buildDesktopMachineOptions,
  buildMobileProjectMachines,
  canMachineRunScheduledMessages,
  canMachineRunSchedules,
  canManageCloudMachinePower,
  canSleepCloudMachineDisplayState,
  canUserRunScheduleOnMachine,
  canWakeCloudMachineDisplayState,
  createCloudMachineProvisionTrackerState,
  detectCloudMachineProvisionTransitions,
  formatCloudMachineDisplayStateLabel,
  formatCloudMachineDisplayStateShortLabel,
  formatCloudMachineLastError,
  formatCloudMachineProvisionStage,
  formatCloudMachineShapeCompactLabel,
  formatCloudMachineShapeLabel,
  isCloudMachineWakeable,
  isHostedCloudMachineTarget,
  isPendingCloudMachineReadyForAutoSelect,
  isReadyCloudMachineLifecycle,
  isWorkspaceServicePrincipalForWorkspace,
  machineSupportsManagedCloudSchedules,
  mapCloudMachineOperationError,
  mapCloudMachineRedemptionError,
  resolveCloudMachineDisplayState,
  resolveCloudMachineQuotaCounts,
  selectWorkspaceCloudMachines,
} from '../src/lib/cloud-machines';
import {
  CloudMachineScheduleAlarmError,
  isShortIntervalForCloudRecurrence,
  isShortIntervalForCloudTrigger,
} from '../src/hooks/use-cloud-machine-schedule-alarms';
import { isLocalProjectMachineOffline } from '../src/lib/chat-landing-git-state';
import { buildVisibleMachineIndex } from '../src/lib/visible-machine-index';
import {
  CLOUD_MACHINE_WAKE_COOLDOWN_MS,
  CLOUD_MACHINE_WAKE_TIMEOUT_MS,
  createCloudMachineWakeCoordinator,
  prepareCloudMachineForRequest,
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
        cloudOperations.cloudMachines.startProvision,
        cloudApi.cloudMachines.startProvision,
        'cloudMachines:startProvision',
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

  it('debounces concurrent send wakes, enforces per-machine cooldown, and clears waking state on timeout or non-ready lifecycle', async () => {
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
      requestEnsureAwake: makeRequest,
      onMarkWaking: (id) => waking.add(id),
      onClearWaking: (id) => waking.delete(id),
    });
    const concurrent = coordinator.ensureAwake({
      workspaceId: 'ws-1',
      machineId,
      isReadyCloudMachine: true,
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
      isReadyCloudMachine: false,
      lifecycleState: 'error',
      requestEnsureAwake: async () => {
        wakeRequests.push(`${nowMs}`);
      },
      onMarkWaking: (id) => waking.add(id),
      onClearWaking: (id) => waking.delete(id),
    });
    expect(wakeRequests).toHaveLength(2);
    expect(waking.has(machineId)).toBe(false);
  });

  it('swallows automatic send-wake errors and propagates forced/manual wake errors', async () => {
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
      requestEnsureAwake: async () => {
        wakeRequests.push('asleep-wake');
      },
      onMarkWaking: (id) => waking.add(id),
      onClearWaking: (id) => waking.delete(id),
    });
    expect(wakeRequests).toEqual(['asleep-wake']);

    nowMs += CLOUD_MACHINE_WAKE_COOLDOWN_MS + 1;
    await coordinator.ensureAwake({
      workspaceId: 'ws-1',
      machineId,
      isReadyCloudMachine: true,
      powerState: 'stopping',
      requestEnsureAwake: async () => {
        wakeRequests.push('stopping-wake');
      },
      onMarkWaking: (id) => waking.add(id),
      onClearWaking: (id) => waking.delete(id),
    });
    expect(wakeRequests).toEqual(['asleep-wake', 'stopping-wake']);

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    nowMs += CLOUD_MACHINE_WAKE_COOLDOWN_MS + 1;
    await expect(
      coordinator.ensureAwake({
        workspaceId: 'ws-1',
        machineId,
        isReadyCloudMachine: true,
        powerState: 'asleep',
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

  it('wakes on reason=send despite stale powerState, resets cooldown on sleep transition, and separates wakeable vs selectable lifecycles', async () => {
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

describe('prepareCloudMachineForRequest', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const cloudId = 'cloud-request-1' as MachineId;
  const heartbeat = (store: ReturnType<typeof createStore>) =>
    store.set(setLodyPresenceStatesAtom, {
      [getLodyMachinePresenceKey(cloudId, 'inst-request-1' as LodyPresenceInstanceId)]: {
        kind: 'machine',
        machineId: cloudId,
        instanceId: 'inst-request-1' as LodyPresenceInstanceId,
        updatedAt: getServerNow(),
      },
    });
  const asleep = makeCloudMachine({
    lodyMachineId: cloudId,
    lifecycleState: 'ready',
    powerState: 'asleep',
  });

  it('wakes a sleeping cloud machine and waits for its heartbeat before the request', async () => {
    vi.useFakeTimers();
    const store = createStore();
    store.set(setLodyPresenceStatesAtom, {});
    let settled: unknown;
    const events: string[] = [];
    const pending = prepareCloudMachineForRequest({
      store,
      machineId: cloudId,
      cloudAccountAvailable: true,
      cloudMachine: asleep,
      wake: async () => {
        events.push('wake');
      },
      // The caller can tell the user before the wait starts.
      onWaking: () => events.push('waking'),
    }).then((result) => (settled = result));
    expect(events).toEqual(['waking', 'wake']);
    await vi.advanceTimersByTimeAsync(10_000);
    // Awake is not enough: the daemon has not recreated its RPC request stream yet.
    expect(settled).toBeUndefined();
    heartbeat(store);
    await expect(pending).resolves.toEqual({ ok: true });
  });

  it('reports a failed wake instead of sending to a sleeping machine', async () => {
    const store = createStore();
    store.set(setLodyPresenceStatesAtom, {});
    await expect(
      prepareCloudMachineForRequest({
        store,
        machineId: cloudId,
        cloudAccountAvailable: true,
        cloudMachine: asleep,
        wake: async () => {
          throw new Error('wake refused');
        },
      })
    ).resolves.toEqual({ ok: false, reason: 'wake_failed' });
  });

  it('gives up when the machine never comes online', async () => {
    vi.useFakeTimers();
    const store = createStore();
    store.set(setLodyPresenceStatesAtom, {});
    const pending = prepareCloudMachineForRequest({
      store,
      machineId: cloudId,
      cloudAccountAvailable: true,
      cloudMachine: asleep,
      wake: async () => {},
      timeoutMs: 5_000,
    });
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(pending).resolves.toEqual({ ok: false, reason: 'wake_timeout' });
  });

  it('sends straight away to an online machine or a machine it cannot wake', async () => {
    const store = createStore();
    const neverWake = async () => {
      throw new Error('must not wake');
    };
    store.set(setLodyPresenceStatesAtom, {});
    // Not a cloud machine: the request reports its own availability.
    await expect(
      prepareCloudMachineForRequest({
        store,
        machineId: cloudId,
        cloudAccountAvailable: true,
        cloudMachine: undefined,
        wake: neverWake,
      })
    ).resolves.toEqual({ ok: true });
    // Local-only builds have no cloud account to wake with.
    await expect(
      prepareCloudMachineForRequest({
        store,
        machineId: cloudId,
        cloudAccountAvailable: false,
        cloudMachine: asleep,
        wake: neverWake,
      })
    ).resolves.toEqual({ ok: true });
    heartbeat(store);
    await expect(
      prepareCloudMachineForRequest({
        store,
        machineId: cloudId,
        cloudAccountAvailable: true,
        cloudMachine: asleep,
        wake: neverWake,
        onWaking: () => {
          throw new Error('an online machine is not woken');
        },
      })
    ).resolves.toEqual({ ok: true });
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
        isRealOnline: false,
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

  it('shows a machine whose daemon heartbeat is live as awake even when a wake is still recorded', () => {
    // The backend may leave `powerState: 'waking'` behind when Tonbo finishes waking
    // after its bounded wait; a live daemon heartbeat is stronger evidence.
    expect(
      resolveCloudMachineDisplayState({
        cloudMachine: { lifecycleState: 'ready', powerState: 'waking' },
        isRealOnline: true,
        isWaking: false,
      })
    ).toBe('awake');
    expect(
      resolveCloudMachineDisplayState({
        cloudMachine: { lifecycleState: 'ready', powerState: 'waking' },
        isRealOnline: true,
        isWaking: true,
      })
    ).toBe('awake');
    expect(
      resolveCloudMachineDisplayState({
        cloudMachine: { lifecycleState: 'ready', powerState: 'waking' },
        isRealOnline: false,
        isWaking: false,
      })
    ).toBe('waking');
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

    const { managedCloudSchedules: _omitted, ...legacyProtocolCapabilities } =
      CURRENT_MACHINE_PROTOCOL_CAPABILITIES;
    const legacyCloudMachine = {
      id: cloudId,
      protocolCapabilities: legacyProtocolCapabilities,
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

    const unloadedServiceCloudMachine = {
      id: 'cloud-unloaded' as MachineId,
      ownerUserId: 'svc_ws_ws-1',
      protocolCapabilities: legacyProtocolCapabilities,
    };

    expect(isWorkspaceServicePrincipalForWorkspace('svc_ws_ws-1', 'ws-1')).toBe(true);
    expect(isWorkspaceServicePrincipalForWorkspace('svc_ws_ws-2', 'ws-1')).toBe(false);
    expect(isWorkspaceServicePrincipalForWorkspace('owner', 'ws-1')).toBe(false);
    expect(
      isHostedCloudMachineTarget({
        machine: unloadedServiceCloudMachine,
        workspaceId: 'ws-1',
        cloudMachinesById: new Map(),
      })
    ).toBe(true);
    expect(
      canMachineRunSchedules({
        machine: unloadedServiceCloudMachine,
        workspaceId: 'ws-1',
        cloudMachinesById: new Map(),
      })
    ).toBe(false);
    expect(
      canMachineRunScheduledMessages({
        machine: unloadedServiceCloudMachine,
        workspaceId: 'ws-1',
        cloudMachinesById: new Map(),
      })
    ).toBe(false);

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
        browserOnline: true,
        presenceAvailable: true,
        machineRemoved: false,
        machineOnlineStatus: 'online',
        cloudMachineWaking: false,
        cloudMachineSleeping: true,
        machineName: 'Lody Cloud Machine',
        machineId: 'cloud-machine-1' as MachineId,
      })
    ).toEqual({
      kind: 'cloud-machine-sleeping',
      machineName: 'Lody Cloud Machine',
      machineId: 'cloud-machine-1',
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

describe('cloud machine synchronous alarm helpers', () => {
  it('detects short intervals and constructs readable CloudMachineScheduleAlarmError instances', () => {
    expect(isShortIntervalForCloudRecurrence({ kind: 'minutes', every: 1 })).toBe(true);
    expect(isShortIntervalForCloudRecurrence({ kind: 'minutes', every: 15 })).toBe(false);
    expect(
      isShortIntervalForCloudTrigger({
        kind: 'interval',
        everyMs: 60_000,
        anchorAt: '2026-12-05T00:00:00.000Z',
      })
    ).toBe(true);
    expect(
      isShortIntervalForCloudTrigger({
        kind: 'interval',
        everyMs: 900_000,
        anchorAt: '2026-12-05T00:00:00.000Z',
      })
    ).toBe(false);

    const err = new CloudMachineScheduleAlarmError('Connect to the internet');
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('CloudMachineScheduleAlarmError');
    expect(err.message).toBe('Connect to the internet');
  });
});

describe('cloud machine provisioning lifecycle, decoding, error mapping, notifications, and mobile placeholders', () => {
  it('decodes startProvision, listReadyForWorkspace, and getWorkspaceAccess for both new and legacy backend payloads', () => {
    expect(cloudOperations.cloudMachines.startProvision.kind).toBe('action');
    expect(cloudOperations.cloudMachines.startProvision.decode).toBeDefined();

    const legacyMachinePayload = {
      id: 'cm-legacy',
      workspaceId: 'ws-1',
      lodyMachineId: 'cloud-legacy',
      displayName: 'Legacy Box',
      shape: 'm-4',
      appliedShape: 'm-4',
      lifecycleState: 'provisioning',
      powerState: 'waking',
      lastWokenAt: null,
      lastError: null,
      createdAt: 1,
      updatedAt: 2,
    };
    const decodedLegacyStart = cloudOperations.cloudMachines.startProvision.decode!({
      machine: legacyMachinePayload,
    });
    expect(decodedLegacyStart.ok).toBe(true);
    if (decodedLegacyStart.ok) {
      expect(decodedLegacyStart.data.machine).toMatchObject({
        lodyMachineId: 'cloud-legacy',
        provisionStage: null,
        provisionStartedAt: null,
        region: '',
      });
    }

    const modernMachinePayload = {
      ...legacyMachinePayload,
      id: 'cm-modern',
      lodyMachineId: 'cloud-modern',
      provisionStage: 'booting_daemon',
      provisionStartedAt: 12345,
      region: 'iad',
    };
    const decodedModernStart = cloudOperations.cloudMachines.startProvision.decode!({
      machine: modernMachinePayload,
    });
    expect(decodedModernStart.ok).toBe(true);
    if (decodedModernStart.ok) {
      expect(decodedModernStart.data.machine).toMatchObject({
        lodyMachineId: 'cloud-modern',
        provisionStage: 'booting_daemon',
        provisionStartedAt: 12345,
        region: 'iad',
      });
    }

    const decodedAccessModern = cloudOperations.cloudMachines.getWorkspaceAccess.decode!({
      workspaceId: 'ws-1',
      supported: true,
      status: 'active',
      maxMachines: 1,
      activeMachineCount: 1,
      readyMachineCount: 0,
      provisioningMachineCount: 1,
      defaultShape: 'm-4',
      allowedShapes: ['m-4', 'm-8'],
      region: 'iad',
      activatedAt: 100,
    });
    expect(decodedAccessModern.ok).toBe(true);
    if (decodedAccessModern.ok) {
      expect(decodedAccessModern.data).toMatchObject({
        readyMachineCount: 0,
        provisioningMachineCount: 1,
      });
    }
  });

  it('promotes provisioning to a first-class display state and formats all stages', () => {
    const provMachine = makeCloudMachine({
      lodyMachineId: 'cloud-prov',
      lifecycleState: 'provisioning',
      powerState: 'waking',
      provisionStage: 'creating_machine',
      region: 'iad',
    });
    expect(
      resolveCloudMachineDisplayState({
        cloudMachine: provMachine,
        isRealOnline: false,
        isWaking: true,
      })
    ).toBe('provisioning');
    expect(
      buildCloudMachineDisplayInfo({
        cloudMachine: provMachine,
        isRealOnline: false,
        isWaking: false,
      })
    ).toEqual({
      shape: 'm-4',
      region: 'iad',
      displayState: 'provisioning',
      provisionStage: 'creating_machine',
    });
    expect(formatCloudMachineDisplayStateLabel('provisioning', t)).toBe('Creating…');
    expect(formatCloudMachineDisplayStateShortLabel('provisioning', t)).toBe('Creating…');
    expect(formatCloudMachineProvisionStage('creating_volume', t)).toContain('storage volume');
    expect(formatCloudMachineProvisionStage('creating_machine', t)).toContain('compute instance');
    expect(formatCloudMachineProvisionStage('booting_daemon', t)).toContain('Lody daemon');
    expect(formatCloudMachineProvisionStage('waiting_for_online', t)).toContain('come online');
    expect(formatCloudMachineProvisionStage(null, t)).toContain('Preparing');
  });

  it('selects workspace cloud machines cleanly and resolves quota counts with legacy fallback', () => {
    const failedOld = makeCloudMachine({
      id: 'cm-err-old',
      lodyMachineId: 'cloud-err',
      lifecycleState: 'error',
      updatedAt: 50,
    });
    const provNew = makeCloudMachine({
      id: 'cm-prov',
      lodyMachineId: 'cloud-prov',
      lifecycleState: 'provisioning',
      updatedAt: 100,
    });
    const readyNew = makeCloudMachine({
      id: 'cm-ready',
      lodyMachineId: 'cloud-ready',
      lifecycleState: 'ready',
      updatedAt: 200,
    });
    const selection = selectWorkspaceCloudMachines([failedOld, provNew, readyNew]);
    expect(selection.primaryReady?.id).toBe('cm-ready');
    expect(selection.primaryProvisioning?.id).toBe('cm-prov');
    expect(selection.primaryFailed?.id).toBe('cm-err-old');

    const fallbackQuota = resolveCloudMachineQuotaCounts(
      { activeMachineCount: 1, maxMachines: 1 },
      [provNew]
    );
    expect(fallbackQuota).toEqual({
      readyCount: 0,
      provisioningCount: 1,
      activeCount: 1,
      maxMachines: 1,
      hasQuotaAvailable: false,
    });

    const serverQuota = resolveCloudMachineQuotaCounts(
      { activeMachineCount: 1, maxMachines: 2, readyMachineCount: 1, provisioningMachineCount: 0 },
      []
    );
    expect(serverQuota).toEqual({
      readyCount: 1,
      provisioningCount: 0,
      activeCount: 1,
      maxMachines: 2,
      hasQuotaAvailable: true,
    });
  });

  it('maps operation error codes and safely formats sanitized vs raw lastError values', () => {
    const codes = [
      'quota_exceeded',
      'machine_busy',
      'tonbo_machine_cleanup_pending',
      'shape_not_allowed',
      'grant_not_active',
      'not_authorized',
      'tonbo_not_configured',
      'daemon_boot_failed',
    ] as const;
    const seen = new Set<string>();
    for (const code of codes) {
      const msg = mapCloudMachineOperationError({ data: { code } }, 'Fallback', t);
      expect(msg).not.toBe('Fallback');
      expect(msg.length).toBeGreaterThan(10);
      seen.add(msg);
    }
    expect(seen.size).toBe(codes.length);

    expect(
      formatCloudMachineLastError('Cloud machine timed out waiting for daemon startup.', t)
    ).toBe('Cloud machine timed out waiting for daemon startup.');
    const fallback =
      'Cloud machine encountered an error. Try waking it again, or remove and recreate it.';
    expect(formatCloudMachineLastError('{"error":"bad_gateway","status":502}', t)).toBe(fallback);
    expect(
      formatCloudMachineLastError('Error: boom\n    at provision (convex/cloud.ts:42:9)', t)
    ).toBe(fallback);
    expect(formatCloudMachineLastError('[CONVEX A(cloudMachines:startProvision)] fail', t)).toBe(
      fallback
    );
    expect(formatCloudMachineLastError('x'.repeat(245), t)).toBe(fallback);
  });

  it('preserves provisioning notification tracker across transient null auth flickers and resets on workspace switch', () => {
    const tracker = createCloudMachineProvisionTrackerState();
    const prov = makeCloudMachine({
      id: 'cm-1',
      workspaceId: 'ws-1',
      lodyMachineId: 'cloud-1',
      lifecycleState: 'provisioning',
    });
    const ready = makeCloudMachine({
      id: 'cm-1',
      workspaceId: 'ws-1',
      lodyMachineId: 'cloud-1',
      lifecycleState: 'ready',
    });

    expect(
      detectCloudMachineProvisionTransitions({ tracker, workspaceId: 'ws-1', machines: [prov] })
    ).toEqual([]);

    expect(
      detectCloudMachineProvisionTransitions({ tracker, workspaceId: null, machines: undefined })
    ).toEqual([]);
    expect(
      detectCloudMachineProvisionTransitions({ tracker, workspaceId: null, machines: [] })
    ).toEqual([]);

    const afterFlicker = detectCloudMachineProvisionTransitions({
      tracker,
      workspaceId: 'ws-1',
      machines: [ready],
    });
    expect(afterFlicker).toHaveLength(1);
    expect(afterFlicker[0]).toMatchObject({ kind: 'ready', machine: ready });

    const ws2Prov = makeCloudMachine({
      id: 'cm-2',
      workspaceId: 'ws-2',
      lodyMachineId: 'cloud-2',
      lifecycleState: 'provisioning',
    });
    const ws2Err = makeCloudMachine({
      id: 'cm-2',
      workspaceId: 'ws-2',
      lodyMachineId: 'cloud-2',
      lifecycleState: 'error',
      lastError: 'Daemon failed to register.',
    });
    expect(
      detectCloudMachineProvisionTransitions({ tracker, workspaceId: 'ws-2', machines: [ws2Prov] })
    ).toEqual([]);
    const ws2Transition = detectCloudMachineProvisionTransitions({
      tracker,
      workspaceId: 'ws-2',
      machines: [ws2Err],
    });
    expect(ws2Transition).toHaveLength(1);
    expect(ws2Transition[0]).toMatchObject({ kind: 'error', machine: ws2Err });
  });

  it('builds mobile project machine options excluding unready cloud machines and appending disabled provisioning placeholders', () => {
    const readyCloudId = 'cloud-ready' as MachineId;
    const provCloudId = 'cloud-prov' as MachineId;
    const errorCloudId = 'cloud-err' as MachineId;
    const readyCloud = makeCloudMachine({
      id: 'cm-r',
      lodyMachineId: readyCloudId,
      displayName: 'Alpha Ready Cloud',
      lifecycleState: 'ready',
      powerState: 'asleep',
    });
    const provCloud = makeCloudMachine({
      id: 'cm-p',
      lodyMachineId: provCloudId,
      displayName: 'Beta Creating Cloud',
      lifecycleState: 'provisioning',
      powerState: 'waking',
      provisionStage: 'booting_daemon',
    });
    const errCloud = makeCloudMachine({
      id: 'cm-e',
      lodyMachineId: errorCloudId,
      displayName: 'Gamma Broken Cloud',
      lifecycleState: 'error',
    });

    const machines = new Map<MachineId, MachineViewMeta>([
      [
        readyCloudId,
        {
          id: readyCloudId,
          name: 'Alpha Ready Cloud',
          ownerUserId: 'svc_ws_ws-1',
          hostType: 'cloud',
          cliVersion: '0.60.0',
          os: 'linux',
          sessions: [],
          raceLimits: {},
        },
      ],
      [
        errorCloudId,
        {
          id: errorCloudId,
          name: 'Gamma Broken Cloud',
          ownerUserId: 'svc_ws_ws-1',
          hostType: 'cloud',
          cliVersion: '',
          os: 'linux',
          sessions: [],
          raceLimits: {},
        },
      ],
    ]);

    const options = buildMobileProjectMachines({
      machines,
      onlineMachineIds: new Set<MachineId>([readyCloudId]),
      localProjectMachineIds: new Set<MachineId>(),
      cloudMachines: [readyCloud, provCloud, errCloud],
      cloudMachinesById: new Map<MachineId, CloudMachineSummary>([
        [readyCloudId, readyCloud],
        [provCloudId, provCloud],
        [errorCloudId, errCloud],
      ]),
      realOnlineMachineIds: new Set<MachineId>(),
      wakingCloudMachineIds: new Set<MachineId>(),
      onlineMachineResources: new Map(),
      selectedMachineId: readyCloudId,
      t,
    });

    expect(options.map((m) => m.id)).toEqual([readyCloudId, provCloudId]);
    expect(options[0]).toMatchObject({
      id: readyCloudId,
      disabledReason: undefined,
      cloud: expect.objectContaining({ displayState: 'asleep' }),
    });
    expect(options[1]).toMatchObject({
      id: provCloudId,
      name: 'Beta Creating Cloud',
      online: false,
      disabledReason: 'Creating…',
      cloud: expect.objectContaining({
        displayState: 'provisioning',
        provisionStage: 'booting_daemon',
      }),
    });
  });

  it('guards desktopMachineOptions and pending auto-select during the waiting_for_online to ready window without duplicating entries', () => {
    const provCloudId = 'cloud-waiting' as MachineId;
    const errCloudId = 'cloud-failed' as MachineId;
    const localId = 'local-mac' as MachineId;

    const provCloud = makeCloudMachine({
      id: 'cm-wait',
      lodyMachineId: provCloudId,
      displayName: 'Waiting Cloud',
      lifecycleState: 'provisioning',
      powerState: 'waking',
      provisionStage: 'waiting_for_online',
    });
    const errCloud = makeCloudMachine({
      id: 'cm-fail',
      lodyMachineId: errCloudId,
      displayName: 'Failed Cloud',
      lifecycleState: 'error',
    });

    const reachableMachines = new Map<MachineId, MachineViewMeta>([
      [
        localId,
        {
          id: localId,
          name: 'MacBook',
          ownerUserId: 'user-1',
          cliVersion: '0.60.0',
          os: 'darwin',
          sessions: [],
          raceLimits: {},
        },
      ],
      [
        provCloudId,
        {
          id: provCloudId,
          name: 'Waiting Cloud',
          ownerUserId: 'svc_ws_ws-1',
          hostType: 'cloud',
          cliVersion: '0.60.0',
          os: 'linux',
          sessions: [],
          raceLimits: {},
        },
      ],
      [
        errCloudId,
        {
          id: errCloudId,
          name: 'Failed Cloud',
          ownerUserId: 'svc_ws_ws-1',
          hostType: 'cloud',
          cliVersion: '0.60.0',
          os: 'linux',
          sessions: [],
          raceLimits: {},
        },
      ],
    ]);

    const cloudMachinesById = new Map<MachineId, CloudMachineSummary>([
      [provCloudId, provCloud],
      [errCloudId, errCloud],
    ]);

    expect(
      isPendingCloudMachineReadyForAutoSelect({
        pendingId: provCloudId,
        machines: reachableMachines,
        cloudMachinesById,
      })
    ).toBe(false);

    const duringWindow = buildDesktopMachineOptions({
      reachableMachines,
      cloudMachines: [provCloud, errCloud],
      cloudMachinesById,
      accessByMachineId: new Map(),
      onlineMachineResources: new Map(),
      realOnlineMachineIds: new Set<MachineId>([localId, provCloudId]),
      wakingCloudMachineIds: new Set<MachineId>(),
      showProjectSharing: false,
    });

    expect(duringWindow.map((item) => item.value)).toEqual([localId, provCloudId]);
    expect(duringWindow[0]).toMatchObject({ value: localId, cloud: null });
    expect(duringWindow[0]?.disabled).toBeUndefined();
    expect(duringWindow[1]).toMatchObject({
      value: provCloudId,
      label: 'Waiting Cloud',
      disabled: true,
      cloud: expect.objectContaining({
        displayState: 'provisioning',
        provisionStage: 'waiting_for_online',
      }),
    });

    const readyCloud: CloudMachineSummary = {
      ...provCloud,
      lifecycleState: 'ready',
      powerState: 'awake',
      provisionStage: null,
    };
    const readyMap = new Map<MachineId, CloudMachineSummary>([
      [provCloudId, readyCloud],
      [errCloudId, errCloud],
    ]);

    expect(
      isPendingCloudMachineReadyForAutoSelect({
        pendingId: provCloudId,
        machines: reachableMachines,
        cloudMachinesById: readyMap,
      })
    ).toBe(true);

    const afterReady = buildDesktopMachineOptions({
      reachableMachines,
      cloudMachines: [readyCloud, errCloud],
      cloudMachinesById: readyMap,
      accessByMachineId: new Map(),
      onlineMachineResources: new Map(),
      realOnlineMachineIds: new Set<MachineId>([localId, provCloudId]),
      wakingCloudMachineIds: new Set<MachineId>(),
      showProjectSharing: false,
    });

    expect(afterReady.map((item) => item.value)).toEqual([localId, provCloudId]);
    expect(afterReady[1]).toMatchObject({
      value: provCloudId,
      cloud: expect.objectContaining({ displayState: 'awake', provisionStage: null }),
    });
    expect(afterReady[1]?.disabled).toBeUndefined();
  });

  it('gates cloud machine wake, sleep, and admin power permissions across display and lifecycle states', () => {
    expect(canWakeCloudMachineDisplayState('asleep', 'ready')).toBe(true);
    expect(canWakeCloudMachineDisplayState('stopping', 'ready')).toBe(true);
    expect(canWakeCloudMachineDisplayState('awake', 'ready')).toBe(false);
    expect(canWakeCloudMachineDisplayState('waking', 'ready')).toBe(false);
    expect(canWakeCloudMachineDisplayState('asleep', 'provisioning')).toBe(false);

    expect(canSleepCloudMachineDisplayState('awake', 'ready')).toBe(true);
    expect(canSleepCloudMachineDisplayState('waking', 'ready')).toBe(true);
    expect(canSleepCloudMachineDisplayState('asleep', 'ready')).toBe(false);
    expect(canSleepCloudMachineDisplayState('stopping', 'ready')).toBe(false);
    expect(canSleepCloudMachineDisplayState('awake', 'updating_spec')).toBe(false);

    expect(canManageCloudMachinePower('owner')).toBe(true);
    expect(canManageCloudMachinePower('admin')).toBe(true);
    expect(canManageCloudMachinePower('member')).toBe(false);
    expect(canManageCloudMachinePower(null)).toBe(false);
  });
});
