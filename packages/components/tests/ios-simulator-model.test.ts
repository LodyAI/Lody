// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import type { IosSimulatorDevice, IosSimulatorResponse } from '@lody/shared';
import * as M from '../src/lib/ios-simulator/ios-simulator-model';

const IOS_18 = 'com.apple.CoreSimulator.SimRuntime.iOS-18-2';
const IOS_17 = 'com.apple.CoreSimulator.SimRuntime.iOS-17-5';
const WATCH_11 = 'com.apple.CoreSimulator.SimRuntime.watchOS-11-0';
const IDLE: M.IosSimulatorPanelStatus = { phase: 'idle' };
const APP_ORIGIN = 'http://localhost:3000';

const device = (o: Partial<IosSimulatorDevice> & { udid: string }): IosSimulatorDevice => ({
  name: o.udid,
  runtime: IOS_18,
  deviceType: 'com.apple.CoreSimulator.SimDeviceType.iPhone-16',
  state: 'Shutdown',
  available: true,
  occupancy: 'available',
  ...o,
});

const catalog = M.toIosSimulatorCatalog([
  device({ udid: 'ipad', name: 'iPad Air', deviceType: 'iPad Air (M2)' }),
  device({ udid: 'pro-10', name: 'iPhone 10 Pro' }),
  device({ udid: 'pro-9', name: 'iPhone 9 Pro' }),
  device({ udid: 'old', name: 'iPhone 15', runtime: IOS_17, state: 'Booted' }),
  device({
    udid: 'watch',
    name: 'Apple Watch Ultra',
    runtime: WATCH_11,
    deviceType: 'Apple Watch',
  }),
  device({ udid: 'custom', name: 'iPhone SE', runtime: 'Custom Runtime' }),
]);
const entries = catalog.devices;

describe('iOS Simulator model', () => {
  afterEach(() => window.localStorage.clear());

  it('gates availability by Mac OS + capability across plaintext and e2ee', () => {
    expect(M.getIosSimulatorPanelAvailability(null)).toBe('hidden');
    for (const mode of [undefined, 'e2ee'] as const) {
      expect(
        M.getIosSimulatorPanelAvailability(
          { os: 'linux', protocolCapabilities: { iosSimulator: 1 } },
          mode
        )
      ).toBe('hidden');
      expect(M.getIosSimulatorPanelAvailability({ os: 'darwin' }, mode)).toBe('upgrade-required');
      expect(
        M.getIosSimulatorPanelAvailability(
          { os: 'darwin', protocolCapabilities: { iosSimulator: 1 } },
          mode
        )
      ).toBe('available');
    }
  });

  it('keeps a ready viewer only on a distinct http(s) origin', () => {
    const ready = (viewerUrl?: string) =>
      M.toIosSimulatorPanelStatus(
        {
          type: 'ios-simulator/control_response',
          sessionId: 's',
          success: true,
          preview: { operationId: 'op', udid: 'a', phase: 'ready', transport: 'local', viewerUrl },
        } as IosSimulatorResponse,
        { appOrigin: APP_ORIGIN }
      );
    expect(ready('http://127.0.0.1:61234/viewer?cap=x')).toMatchObject({
      phase: 'ready',
      viewerOrigin: 'http://127.0.0.1:61234',
      transport: 'local',
    });
    expect(ready(`${APP_ORIGIN}/viewer`)).toMatchObject({ phase: 'failed' });
    expect(ready('javascript:alert(1)')).toMatchObject({ phase: 'failed' });
    expect(ready(undefined)).toMatchObject({ phase: 'failed' });
  });

  it('enforces occupancy, current-preview actions, and selection priority', () => {
    const entry = (o: Partial<IosSimulatorDevice>) =>
      M.toIosSimulatorDeviceEntry(device({ udid: 'a', ...o }));
    expect(
      M.getIosSimulatorDeviceAction(entry({ state: 'Booted', occupancy: 'other-session' }), IDLE)
    ).toEqual({ kind: 'occupied' });
    const own = entry({ state: 'Booted', occupancy: 'this-session' });
    expect(
      M.getIosSimulatorDeviceAction(own, { phase: 'preparing', udid: 'a', stage: 'connecting' })
    ).toEqual({ kind: 'current' });
    expect(
      M.getIosSimulatorDeviceAction(own, {
        phase: 'closed',
        udid: 'a',
        operationId: 'op',
        transport: 'remote',
      })
    ).toEqual({ kind: 'preview' });

    const ready: M.IosSimulatorPanelStatus = {
      phase: 'ready',
      udid: 'pro-9',
      operationId: 'op',
      viewerUrl: 'http://x',
      viewerOrigin: 'http://x',
      transport: 'local',
    };
    expect(M.resolveIosSimulatorSelection(entries, { chosenUdid: 'ipad', status: ready })).toBe(
      'ipad'
    );
    expect(M.resolveIosSimulatorSelection(entries, { preferredUdid: 'ipad', status: ready })).toBe(
      'pro-9'
    );
    expect(M.resolveIosSimulatorSelection(entries, { preferredUdid: 'ipad', status: IDLE })).toBe(
      'ipad'
    );
    const held = [
      ...entries,
      M.toIosSimulatorDeviceEntry(device({ udid: 'held', occupancy: 'this-session' })),
    ];
    expect(M.resolveIosSimulatorSelection(held, { preferredUdid: 'gone', status: IDLE })).toBe(
      'held'
    );
    expect(M.resolveIosSimulatorSelection(entries, { status: IDLE })).toBe('old');
    expect(M.resolveIosSimulatorSelection([], { status: IDLE })).toBeNull();
  });

  it('validates viewer handshake, scopes preferences, and redacts diagnostics', () => {
    const msg = { type: 'lody:ios-simulator:state', operationId: 'op', state: 'ready' };
    expect(M.parseIosSimulatorViewerState(msg, 'op')).toBe('ready');
    expect(M.parseIosSimulatorViewerState(msg, 'other-op')).toBeNull();
    expect(M.parseIosSimulatorViewerState({ ...msg, state: 'hacked' }, 'op')).toBeNull();
    expect(M.parseIosSimulatorViewerState({ ...msg, type: 'x' }, 'op')).toBeNull();
    expect(M.parseIosSimulatorViewerState('ready', 'op')).toBeNull();

    const scope = { workspaceId: 'w1', machineId: 'm1', sessionId: 's1' };
    M.writeIosSimulatorSelectedDevice(scope, 'pro-9');
    expect(M.readIosSimulatorSelectedDevice(scope)).toBe('pro-9');
    expect(M.readIosSimulatorSelectedDevice({ ...scope, workspaceId: 'w2' })).toBeNull();
    expect(M.readIosSimulatorSelectedDevice({ ...scope, machineId: 'm2' })).toBeNull();
    expect(M.readIosSimulatorSelectedDevice({ ...scope, sessionId: 's2' })).toBeNull();

    expect(
      M.redactIosSimulatorText(
        'GET https://abc.trycloudflare.com/view?token=s3cret failed token=abc123 for 0A1B2C3D-1111-2222-3333-444455556666 at /Users/alice/Library aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
      )
    ).toBe('GET <url> failed token=<redacted> for <id> at /Users/<user>/Library <redacted>');

    const text = M.buildIosSimulatorDiagnostics({
      now: new Date('2026-09-27T00:00:00.000Z'),
      machine: { os: 'darwin', cliVersion: '1.2.3', online: 'online', local: false },
      availability: 'available',
      status: {
        phase: 'ready',
        udid: 'pro-9',
        operationId: 'op',
        viewerUrl: 'https://secret-tunnel.example/viewer?capability=xyz',
        viewerOrigin: 'https://secret-tunnel.example',
        transport: 'remote',
      },
      viewerState: 'disconnected',
      device: entries[2],
      runtime: catalog.runtimes[0],
      catalog: { phase: 'ready', deviceCount: entries.length },
    });
    expect(text).toContain('preview: ready transport=remote viewer=disconnected');
    expect(text).toContain('device: iPhone 9 Pro');
    expect(text).not.toContain('secret-tunnel');
    expect(text).not.toContain('capability');
  });
});
