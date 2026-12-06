import { describe, expect, it } from 'vitest';

import {
  CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
  MACHINE_PROTOCOL_CAPABILITIES,
  MANAGED_CLOUD_SCHEDULES_PROTOCOL_VERSION,
  OPERATION_INBOX_PROTOCOL_VERSION,
  machineSupportsManagedCloudSchedules,
  machineSupportsSchedulesProtocol,
  negotiatedAcpCapabilitiesRefreshForce,
  negotiatedAcpModelOptionsRead,
  resolveNewSessionHistoryBackend,
} from '../src/machine-protocol-capabilities';
import { getSessionCancelRequestMarker, planSessionCancel } from '../src/session-cancel-request';
import {
  MachineAcpCapabilitiesRefreshRequestSchema,
  safeParseLocalSessionControlRequest,
} from '../src/message-schemas';

it('negotiates a new backend preference without changing explicit persisted choices', () => {
  expect(resolveNewSessionHistoryBackend(undefined, { preferred: 'roost' })).toBe('loro');
  expect(
    resolveNewSessionHistoryBackend(
      { protocolCapabilities: { sessionHistory: 1 } },
      { preferred: 'roost' }
    )
  ).toBe('loro');
  expect(
    resolveNewSessionHistoryBackend(
      { protocolCapabilities: CURRENT_MACHINE_PROTOCOL_CAPABILITIES },
      { preferred: 'roost' }
    )
  ).toBe('roost');
  expect(() => resolveNewSessionHistoryBackend(undefined, { requested: 'roost' })).toThrow(
    'Update the machine'
  );
  expect(
    resolveNewSessionHistoryBackend(undefined, { requested: 'loro', preferred: 'roost' })
  ).toBe('loro');
});

describe('ACP capability refresh cache protocol capability', () => {
  // The refresh request as a daemon without this capability parses it: the same
  // strict schema minus the field that build never declared. Derived from the
  // current schema so it cannot drift away from what actually shipped.
  const previousGenerationRequestSchema = MachineAcpCapabilitiesRefreshRequestSchema.omit({
    force: true,
  });
  const buildRequest = (
    machine: { protocolCapabilities?: Record<string, number> } | undefined
  ) => ({
    type: 'machine/acp-capabilities-refresh' as const,
    machineId: 'machine-1',
    workspaceId: 'workspace-1',
    configId: 'config-1',
    ...negotiatedAcpCapabilitiesRefreshForce(machine, true),
  });

  it.each([
    { name: 'no advertised capabilities', machine: undefined },
    {
      name: 'an unrelated capability set',
      machine: { protocolCapabilities: { providerSetup: 1 } },
    },
    {
      name: 'a zero version',
      machine: { protocolCapabilities: { acpCapabilityRefreshCache: 0 } },
    },
  ])('sends a request a previous-generation daemon still accepts given $name', ({ machine }) => {
    const request = buildRequest(machine);

    // Not just "force is falsy": a strict schema rejects the key even when its
    // value is undefined, so the key must be absent from the payload entirely.
    expect(Object.keys(request)).not.toContain('force');
    expect(previousGenerationRequestSchema.safeParse(request).success).toBe(true);
    expect(safeParseLocalSessionControlRequest(JSON.stringify(request)).success).toBe(true);
  });

  it('sends force only to a daemon that advertised the capability', () => {
    const request = buildRequest({ protocolCapabilities: CURRENT_MACHINE_PROTOCOL_CAPABILITIES });

    expect(request.force).toBe(true);
    expect(safeParseLocalSessionControlRequest(JSON.stringify(request)).success).toBe(true);
    // The regression this negotiation prevents: a previous-generation daemon
    // rejects the whole request rather than ignoring an unknown field.
    expect(previousGenerationRequestSchema.safeParse(request).success).toBe(false);
  });
});

describe('model option read negotiation', () => {
  // What a daemon without `acpModelOptionsRead` parses: the same strict schema
  // minus the field it never declared.
  const previousGenerationRequestSchema = MachineAcpCapabilitiesRefreshRequestSchema.omit({
    readModelOptions: true,
  });
  const buildRequest = (
    machine: { protocolCapabilities?: Record<string, number> } | undefined
  ) => ({
    type: 'machine/acp-capabilities-refresh' as const,
    machineId: 'machine-1',
    workspaceId: 'workspace-1',
    configId: 'config-1',
    force: true,
    ...negotiatedAcpModelOptionsRead(machine, true),
  });

  it('omits the field for a daemon that cannot read models', () => {
    const request = buildRequest({ protocolCapabilities: { acpCapabilityRefreshCache: 1 } });

    expect(Object.keys(request)).not.toContain('readModelOptions');
    expect(previousGenerationRequestSchema.safeParse(request).success).toBe(true);
  });

  it('asks a current daemon to read every model, on both planes', () => {
    const request = buildRequest({ protocolCapabilities: CURRENT_MACHINE_PROTOCOL_CAPABILITIES });

    expect(request.readModelOptions).toBe(true);
    expect(MachineAcpCapabilitiesRefreshRequestSchema.safeParse(request).success).toBe(true);
    expect(safeParseLocalSessionControlRequest(JSON.stringify(request)).success).toBe(true);
    expect(previousGenerationRequestSchema.safeParse(request).success).toBe(false);
  });
});

describe('managed cloud schedules protocol capability', () => {
  it('advertises managedCloudSchedules on current builds while keeping legacy private schedule gating intact', () => {
    expect(
      CURRENT_MACHINE_PROTOCOL_CAPABILITIES[MACHINE_PROTOCOL_CAPABILITIES.managedCloudSchedules]
    ).toBe(MANAGED_CLOUD_SCHEDULES_PROTOCOL_VERSION);
    expect(
      machineSupportsManagedCloudSchedules({
        protocolCapabilities: CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
      })
    ).toBe(true);

    const preUpgradeDaemon = { protocolCapabilities: { schedules: 4 } };
    expect(machineSupportsSchedulesProtocol(preUpgradeDaemon)).toBe(true);
    expect(machineSupportsManagedCloudSchedules(preUpgradeDaemon)).toBe(false);
    expect(machineSupportsManagedCloudSchedules(undefined)).toBe(false);
  });
});

describe('planSessionCancel', () => {
  const fixedId = () => 'cancel-1';

  it('persists durable interrupt policy only when the machine advertises sessionCancelPolicy', () => {
    const currentMachine = { protocolCapabilities: CURRENT_MACHINE_PROTOCOL_CAPABILITIES };
    expect(planSessionCancel(currentMachine, 'assistant-1', 'interrupt', fixedId)).toEqual({
      rpc: { cancelId: 'cancel-1', pauseInbox: false },
      durable: {
        kind: 'control-request',
        cancelRequest: { id: 'cancel-1', turnId: 'assistant-1', pauseInbox: false },
        lastCanceledTurn: getSessionCancelRequestMarker('cancel-1'),
      },
      pauseLocalDrafts: false,
    });

    // Older inbox-capable daemon without sessionCancelPolicy: RPC only, never a raw marker.
    const prePolicyMachine = {
      protocolCapabilities: {
        [MACHINE_PROTOCOL_CAPABILITIES.operationInbox]: OPERATION_INBOX_PROTOCOL_VERSION,
      },
    };
    expect(planSessionCancel(prePolicyMachine, 'assistant-1', 'interrupt', fixedId)).toEqual({
      rpc: { cancelId: 'cancel-1', pauseInbox: false },
      durable: { kind: 'none' },
      pauseLocalDrafts: false,
    });

    // Legacy daemon without operationInbox: immediate RPC only, no durable Stop marker.
    expect(planSessionCancel(undefined, 'assistant-1', 'interrupt', fixedId)).toEqual({
      rpc: {},
      durable: { kind: 'none' },
      pauseLocalDrafts: false,
    });
  });

  it('pauses local drafts and persists Stop semantics with absent pauseInbox', () => {
    const currentMachine = { protocolCapabilities: CURRENT_MACHINE_PROTOCOL_CAPABILITIES };
    expect(planSessionCancel(currentMachine, 'assistant-1', 'stop', fixedId)).toEqual({
      rpc: { cancelId: 'cancel-1' },
      durable: {
        kind: 'control-request',
        cancelRequest: { id: 'cancel-1', turnId: 'assistant-1', pauseInbox: undefined },
        lastCanceledTurn: getSessionCancelRequestMarker('cancel-1'),
      },
      pauseLocalDrafts: true,
    });

    expect(planSessionCancel(undefined, 'assistant-1', 'stop', fixedId)).toEqual({
      rpc: {},
      durable: { kind: 'legacy-turn-marker', lastCanceledTurn: 'assistant-1' },
      pauseLocalDrafts: true,
    });
  });
});
