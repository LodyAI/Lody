import { afterEach, expect, it } from 'vitest';
import { LocalMachineRpcRequestSchema, type IosSimulatorDevice } from '@lody/shared';
import { MessageHandler } from '@/lib/message-handler';
import type { Logger } from '@/utils/logger';
import { DeviceControlLeases } from '../device-preview/service';
import { IosSimulatorService, parseSimulatorDevices } from './service';

const udid = '5519CB11-71C9-46D9-AEFF-73C96F1104E0';
const device: IosSimulatorDevice = {
  udid,
  name: 'Phone',
  runtime: 'iOS 26',
  deviceType: 'iPhone',
  state: 'Booted',
  available: true,
  occupancy: 'available',
};
const logger = new Proxy({} as Logger, {
  get: (_, k) => (k === 'child' ? () => logger : async () => {}),
});
const deferred = <T = void>() => {
  let resolve!: (v: T) => void;
  return { promise: new Promise<T>((r) => (resolve = r)), resolve };
};
const services: IosSimulatorService[] = [];
afterEach(async () => void (await Promise.all(services.splice(0).map((s) => s.closeAll()))));

it('validates simctl output, derives agent ingress user, and fences idle exterior reads', async () => {
  expect(
    parseSimulatorDevices({
      devices: {
        'com.apple.CoreSimulator.SimRuntime.iOS-26-0': [
          {
            udid,
            name: 'Phone',
            state: 'Shutdown',
            isAvailable: false,
            availabilityError: 'Missing',
          },
        ],
        'com.apple.CoreSimulator.SimRuntime.watchOS-26-0': [],
      },
    })
  ).toEqual([
    expect.objectContaining({
      available: false,
      runtime: 'iOS 26.0',
      unavailableReason: 'Missing',
    }),
  ]);
  expect(() => parseSimulatorDevices({ devices: { ios: [{ udid: '../../bad' }] } })).toThrow();

  const auth = new IosSimulatorService({
    workspaceId: 'w',
    logger,
    runtimeBaseUrl: 'https://example.test',
    authorize: async (r) => {
      if (r.sessionId !== 's' || r.requestedByUserId !== 'owner') throw Error('denied');
    },
    list: async () => [device],
  });
  services.push(auth);
  let requesterUserId: string | undefined;
  const handler: MessageHandler = Object.assign(Object.create(MessageHandler.prototype), {
    iosSimulatorService: auth,
    executionService: {
      getActiveInvocationContext: (sid: string) =>
        sid === 's' && requesterUserId ? { requesterUserId } : null,
    },
  });
  const input = {
    machineId: 'm',
    workspaceId: 'w',
    method: 'ios-simulator/agent-control',
    params: { sessionId: 's', command: { action: 'list' } },
  };
  const req = LocalMachineRpcRequestSchema.parse(input);
  expect(
    LocalMachineRpcRequestSchema.safeParse({
      ...input,
      params: { ...input.params, requestedByUserId: 'owner' },
    }).success
  ).toBe(false);
  expect(await handler.handleLocalMachineRpc(req)).toMatchObject({
    ok: true,
    result: { success: false, error: 'denied' },
  });
  requesterUserId = 'teammate';
  expect(await handler.handleLocalMachineRpc(req)).toMatchObject({
    ok: true,
    result: { success: false, error: 'denied' },
  });
  requesterUserId = 'owner';
  expect(await handler.handleLocalMachineRpc(req)).toMatchObject({
    ok: true,
    result: { success: true, devices: [device] },
  });

  const leases = new DeviceControlLeases();
  const asset = {
    geometry: {
      width: 100,
      height: 200,
      screen: { x: 10, y: 10, width: 80, height: 180, radius: 5 },
      buttons: [] as [],
    },
    pngBase64: 'synthetic',
  };
  const pending = deferred<typeof asset>(),
    entered = deferred();
  const ext = new IosSimulatorService({
    workspaceId: 'idle',
    logger,
    leases,
    runtimeBaseUrl: 'https://example.test',
    authorize: async () => {},
    list: async () => [{ ...device, state: 'Shutdown' }],
    binary: async () => '/managed/Baguette',
    boot: async () => {
      throw Error('no boot');
    },
    process: async () => {
      throw Error('no stream');
    },
    exterior: async () => (entered.resolve(), pending.promise),
  });
  services.push(ext);
  ext.enableRemote();
  const extReq = {
    sessionId: 's',
    requestedByUserId: 'u',
    command: { action: 'exterior' as const, udid },
  };
  const remoteRes = ext.control(extReq, true, async () => {});
  await entered.promise;
  expect(leases.occupancy(udid, 'other')).toBe('available');
  ext.revokeRemote();
  pending.resolve(asset);
  expect(await remoteRes).toMatchObject({ success: false });
  expect(await ext.control(extReq, false)).toMatchObject({ success: true, exterior: asset });
});

it('streams multiple distinct iOS simulators concurrently for one session without aborting siblings', async () => {
  const secondUdid = '6620DC22-82DA-47EA-BF00-84DA7F2215F1';
  const devices: IosSimulatorDevice[] = [
    device,
    { ...device, udid: secondUdid, name: 'Phone 17', runtime: 'iOS 17' },
  ];
  const leases = new DeviceControlLeases();
  let endpointSeq = 0;
  const bothAcquired = deferred<void>();
  const releasedEndpoints: string[] = [];
  const service = new IosSimulatorService({
    workspaceId: 'w',
    leases,
    logger,
    runtimeBaseUrl: 'https://example.test',
    authorize: async () => {},
    list: async () => devices,
    boot: async () => {},
    binary: async () => '/managed/Baguette',
    process: async () => {
      const done = deferred<void>();
      return {
        port: 1,
        closed: done.promise,
        control: async () => {},
        stop: async () => done.resolve(),
      };
    },
    gateway: async ({ operationId }) => ({
      port: 2 + endpointSeq,
      path: `/simulator/${operationId}/`,
      remotePath: `/simulator/${operationId}/remote/`,
      close: async () => {},
    }),
    localProxy: {
      acquire: async ({ sessionId, target }) => {
        expect(sessionId).toBe('s');
        const endpointId = `ep-${++endpointSeq}`;
        if (endpointSeq === 2) bothAcquired.resolve();
        return {
          endpointId,
          kind: 'local-proxy',
          viewerUrl: `http://127.0.0.1:2${target.path}?token=${endpointId}`,
          capabilities: { visualAnnotation: false, shareable: false },
          createdAt: 0,
        };
      },
      release: async (sessionId, endpointId) => {
        expect(sessionId).toBe('s');
        releasedEndpoints.push(endpointId);
      },
    },
  });
  services.push(service);

  const first = await service.control(
    { sessionId: 's', requestedByUserId: 'u', command: { action: 'start', udid } },
    false
  );
  const second = await service.control(
    { sessionId: 's', requestedByUserId: 'u', command: { action: 'start', udid: secondUdid } },
    false
  );
  expect(first.success).toBe(true);
  expect(second.success).toBe(true);
  expect(first.preview?.operationId).not.toBe(second.preview?.operationId);

  await bothAcquired.promise;

  expect(leases.occupancy('ios:' + udid, 'other')).toBe('other-session');
  expect(leases.occupancy('ios:' + secondUdid, 'other')).toBe('other-session');

  await service.control(
    {
      sessionId: 's',
      requestedByUserId: 'u',
      command: { action: 'stop', operationId: second.preview!.operationId },
    },
    false
  );
  expect(leases.occupancy('ios:' + secondUdid, 'other')).toBe('available');
  expect(leases.occupancy('ios:' + udid, 'other')).toBe('other-session');
  expect(releasedEndpoints).toHaveLength(1);

  const defaultStatus = await service.control(
    { sessionId: 's', requestedByUserId: 'u', command: { action: 'status' } },
    false
  );
  expect(defaultStatus.preview?.operationId).toBe(first.preview!.operationId);
  expect(defaultStatus.preview?.phase).toBe('ready');

  await service.closeSession('s');
  expect(leases.occupancy('ios:' + udid, 'other')).toBe('available');
  expect(releasedEndpoints).toHaveLength(2);
});
