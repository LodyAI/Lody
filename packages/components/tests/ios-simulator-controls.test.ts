import { describe, expect, it } from 'vitest';
import * as M from '../src/lib/ios-simulator/ios-simulator-model';

describe('iOS Simulator hardware controls', () => {
  it('detects action button from deviceType and disables unsupported controls per family', () => {
    for (const [args, want] of [
      [['iphone', 'iPhone 16', 'iPhone SE'], true],
      [['iphone', 'iPhone 15', 'Project Pro'], false],
      [['iphone', 'com.apple.CoreSimulator.SimDeviceType.iPhone-15-Pro'], true],
      [['iphone', '', 'iPhone SE'], false],
      [['watch', 'Apple-Watch-Ultra-2-49mm'], true],
      [['watch', 'Apple-Watch-Series-10-46mm'], false],
    ] as const) {
      expect(M.hasActionButton(args[0], args[1], args[2])).toBe(want);
    }
    expect(
      M.getIosSimulatorControlAvailability({
        family: 'iphone',
        deviceType: 'com.apple.CoreSimulator.SimDeviceType.iPhone-15',
      })
    ).toMatchObject({
      action: false,
      home: true,
      'rotate-left': true,
      'volume-up': true,
      text: true,
    });
    expect(
      M.getIosSimulatorControlAvailability({
        family: 'watch',
        deviceType: 'Apple-Watch-Series-10-46mm',
      })
    ).toMatchObject({ 'rotate-left': false, shake: false, 'volume-up': false, home: true });
  });

  it('rotates DeviceKit exterior geometry and screen insets across quarter turns', () => {
    const ext = {
      width: 440,
      height: 900,
      screen: { x: 20, y: 10, width: 390, height: 840, radius: 40 },
      buttons: [],
    };
    expect(M.getIosSimulatorExteriorGeometry(ext, 0)).toEqual({
      width: 440,
      height: 900,
      screen: { top: 10, right: 30, bottom: 50, left: 20 },
      portrait: { width: 440, height: 900 },
    });
    expect(M.getIosSimulatorExteriorGeometry(ext, 1)).toMatchObject({
      width: 900,
      height: 440,
      screen: { top: 20, right: 10, bottom: 30, left: 50 },
    });
    expect(M.getIosSimulatorExteriorGeometry(ext, 2)).toMatchObject({
      width: 440,
      height: 900,
      screen: { top: 50, right: 20, bottom: 10, left: 30 },
    });
    expect(M.getIosSimulatorExteriorGeometry(ext, 3)).toMatchObject({
      width: 900,
      height: 440,
      screen: { top: 30, right: 50, bottom: 20, left: 10 },
    });
  });
});

describe('iOS Simulator input limits & capture replies', () => {
  it('opens web addresses and app deep links, never executable or local schemes', () => {
    for (const [url, want] of [
      ['https://example.com/a?b=c', null],
      ['  myapp://settings/profile ', null],
      ['javascript:alert(1)', 'scheme'],
      ['data:text/html,hi', 'scheme'],
      ['file:///etc/hosts', 'scheme'],
      ['example.com', 'invalid'],
      ['', 'empty'],
      [`https://x.test/${'a'.repeat(2048)}`, 'too-long'],
    ] as const) {
      expect(M.validateIosSimulatorUrl(url)).toBe(want);
    }
  });

  it('accepts only a valid bounded PNG answer for the exact request', () => {
    const png = () => {
      const b = new Uint8Array(16);
      b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      return b.buffer;
    };
    const reply = (f: Record<string, unknown>) => ({
      type: 'lody:ios-simulator:capture-result',
      operationId: 'op',
      requestId: 'req',
      ...f,
    });
    const data = png();
    expect(
      M.parseIosSimulatorCaptureResult(reply({ mimeType: 'image/png', data }), 'op', 'req')
    ).toEqual({ ok: true, bytes: data });
    expect(M.parseIosSimulatorCaptureResult(reply({ data }), 'op', 'other-req')).toBeNull();
    expect(M.parseIosSimulatorCaptureResult(reply({ data }), 'other-op', 'req')).toBeNull();
    expect(
      M.parseIosSimulatorCaptureResult({ ...reply({ data }), type: 'x' }, 'op', 'req')
    ).toBeNull();
    expect(
      M.parseIosSimulatorCaptureResult(reply({ mimeType: 'image/jpeg', data: png() }), 'op', 'req')
    ).toEqual({ ok: false, error: 'failed' });
    expect(
      M.parseIosSimulatorCaptureResult(
        reply({ mimeType: 'image/png', data: new ArrayBuffer(16) }),
        'op',
        'req'
      )
    ).toEqual({ ok: false, error: 'failed' });
    expect(
      M.parseIosSimulatorCaptureResult(
        reply({
          mimeType: 'image/png',
          data: new ArrayBuffer(M.IOS_SIMULATOR_CAPTURE_MAX_BYTES + 1),
        }),
        'op',
        'req'
      )
    ).toEqual({ ok: false, error: 'too-large' });
    expect(M.parseIosSimulatorCaptureResult(reply({ error: 'unavailable' }), 'op', 'req')).toEqual({
      ok: false,
      error: 'unavailable',
    });
    expect(M.parseIosSimulatorCaptureResult(reply({ error: 'weird' }), 'op', 'req')).toEqual({
      ok: false,
      error: 'failed',
    });
  });
});
