import { describe, expect, it } from 'vitest';

import {
  CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
  MACHINE_PROTOCOL_CAPABILITIES,
  MANAGED_CLOUD_SCHEDULES_PROTOCOL_VERSION,
  MEMORY_PROVIDERS_PROTOCOL_VERSION,
  MEMORY_REPOS_PROTOCOL_VERSION,
  machineSupportsCodeCollabV3Feature,
  machineSupportsCodeCollabV3LocalBinary,
  machineSupportsCodeCollabV3LocalBrowse,
  machineSupportsCodeCollabV3LocalDiff,
  machineSupportsCodeCollabV3LocalDiffList,
  machineSupportsCodeCollabV3LocalFiles,
  machineSupportsCodeCollabV3LocalSave,
  machineSupportsFreshMemoryRead,
  machineSupportsManagedCloudSchedules,
  machineSupportsMemoryRepos,
  machineSupportsSchedulesProtocol,
  negotiatedAcpCapabilitiesRefreshForce,
  negotiatedAcpModelOptionsRead,
  resolveNewSessionHistoryBackend,
} from '../src/machine-protocol-capabilities';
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

describe('memory repo protocol capability', () => {
  it('advertises memoryProviders v5 while keeping fresh-read gating at v4', () => {
    expect(MEMORY_PROVIDERS_PROTOCOL_VERSION).toBe(5);
    expect(MEMORY_REPOS_PROTOCOL_VERSION).toBe(5);
    expect(
      CURRENT_MACHINE_PROTOCOL_CAPABILITIES[MACHINE_PROTOCOL_CAPABILITIES.memoryProviders]
    ).toBe(5);
    expect(machineSupportsFreshMemoryRead({ protocolCapabilities: { memoryProviders: 3 } })).toBe(
      false
    );
    expect(machineSupportsFreshMemoryRead({ protocolCapabilities: { memoryProviders: 4 } })).toBe(
      true
    );
    expect(machineSupportsMemoryRepos({ protocolCapabilities: { memoryProviders: 4 } })).toBe(
      false
    );
    expect(machineSupportsMemoryRepos({ protocolCapabilities: { memoryProviders: 5 } })).toBe(true);
    expect(machineSupportsMemoryRepos(undefined)).toBe(false);
  });
});

describe('Code Collab v3 local capability keys', () => {
  it('omits Rust-only v3 capabilities from TS CURRENT_MACHINE_PROTOCOL_CAPABILITIES and matches exact v1', () => {
    expect(
      CURRENT_MACHINE_PROTOCOL_CAPABILITIES[MACHINE_PROTOCOL_CAPABILITIES.codeCollabV3LocalBrowse]
    ).toBeUndefined();
    expect(
      CURRENT_MACHINE_PROTOCOL_CAPABILITIES[MACHINE_PROTOCOL_CAPABILITIES.codeCollabV3LocalDiffList]
    ).toBeUndefined();

    expect(
      machineSupportsCodeCollabV3LocalBrowse({
        protocolCapabilities: { codeCollabV3LocalBrowse: 1, unknownFutureKey: 99 },
      })
    ).toBe(true);
    expect(
      machineSupportsCodeCollabV3LocalBrowse({
        protocolCapabilities: { codeCollabV3LocalBrowse: 2 },
      })
    ).toBe(false);
    expect(
      machineSupportsCodeCollabV3LocalDiffList({
        protocolCapabilities: { codeCollabV3LocalDiffList: 1 },
      })
    ).toBe(true);
    expect(
      machineSupportsCodeCollabV3LocalDiffList({
        protocolCapabilities: { codeCollabV3LocalDiffList: 0 },
      })
    ).toBe(false);

    const allV3Keys = [
      MACHINE_PROTOCOL_CAPABILITIES.codeCollabV3LocalBrowse,
      MACHINE_PROTOCOL_CAPABILITIES.codeCollabV3LocalDiffList,
      MACHINE_PROTOCOL_CAPABILITIES.codeCollabV3LocalFiles,
      MACHINE_PROTOCOL_CAPABILITIES.codeCollabV3LocalDiff,
      MACHINE_PROTOCOL_CAPABILITIES.codeCollabV3LocalSave,
      MACHINE_PROTOCOL_CAPABILITIES.codeCollabV3LocalBinary,
      MACHINE_PROTOCOL_CAPABILITIES.codeCollabV3StreamsBrowse,
      MACHINE_PROTOCOL_CAPABILITIES.codeCollabV3StreamsDiffList,
      MACHINE_PROTOCOL_CAPABILITIES.codeCollabV3StreamsFiles,
      MACHINE_PROTOCOL_CAPABILITIES.codeCollabV3StreamsDiff,
      MACHINE_PROTOCOL_CAPABILITIES.codeCollabV3StreamsSave,
      MACHINE_PROTOCOL_CAPABILITIES.codeCollabV3E2eeBrowse,
      MACHINE_PROTOCOL_CAPABILITIES.codeCollabV3E2eeDiffList,
      MACHINE_PROTOCOL_CAPABILITIES.codeCollabV3E2eeFiles,
      MACHINE_PROTOCOL_CAPABILITIES.codeCollabV3E2eeDiff,
      MACHINE_PROTOCOL_CAPABILITIES.codeCollabV3E2eeSave,
    ];
    for (const key of allV3Keys) {
      expect(CURRENT_MACHINE_PROTOCOL_CAPABILITIES[key]).toBeUndefined();
    }

    expect(
      machineSupportsCodeCollabV3LocalBrowse({
        protocolCapabilities: { codeCollabV3LocalFiles: 1 },
      })
    ).toBe(true);
    expect(
      machineSupportsCodeCollabV3LocalFiles({
        protocolCapabilities: { codeCollabV3LocalBrowse: 1 },
      })
    ).toBe(false);
    expect(
      machineSupportsCodeCollabV3LocalDiffList({
        protocolCapabilities: { codeCollabV3LocalDiff: 1 },
      })
    ).toBe(true);
    expect(
      machineSupportsCodeCollabV3LocalDiff({
        protocolCapabilities: { codeCollabV3LocalDiffList: 1 },
      })
    ).toBe(false);
    expect(
      machineSupportsCodeCollabV3LocalSave({ protocolCapabilities: { codeCollabV3LocalSave: 1 } })
    ).toBe(false);
    expect(
      machineSupportsCodeCollabV3LocalSave({
        protocolCapabilities: { codeCollabV3LocalFiles: 1, codeCollabV3LocalSave: 1 },
      })
    ).toBe(true);
    expect(
      machineSupportsCodeCollabV3LocalBinary({
        protocolCapabilities: { codeCollabV3LocalBinary: 1 },
      })
    ).toBe(true);

    expect(
      machineSupportsCodeCollabV3Feature(
        { protocolCapabilities: { codeCollabV3StreamsFiles: 1, codeCollabV3StreamsSave: 1 } },
        'streams',
        'save'
      )
    ).toBe(true);
    expect(
      machineSupportsCodeCollabV3Feature(
        { protocolCapabilities: { codeCollabV3StreamsFiles: 1, codeCollabV3StreamsSave: 1 } },
        'e2ee',
        'save'
      )
    ).toBe(false);
    expect(
      machineSupportsCodeCollabV3Feature(
        { protocolCapabilities: { codeCollabV3E2eeDiff: 1 } },
        'e2ee',
        'diffList'
      )
    ).toBe(true);
  });
});
