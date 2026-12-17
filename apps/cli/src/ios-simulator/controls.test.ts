import { describe, expect, it } from 'vitest';
import { IosSimulatorDeviceControlSchema } from '@lody/shared';
import {
  createSimulatorDeviceControls,
  parseIdleSimulatorExterior,
  readSimulatorExterior,
} from './controls';

describe('iOS simulator device controls & exterior', () => {
  it('maps typed commands, commits rotation on ACK, pastes Unicode, and prepares keyboard', async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const pasted: string[] = [];
    let fail = false;
    const ctrl = createSimulatorDeviceControls({
      udid: 'dev',
      port: 1234,
      signal: new AbortController().signal,
      active: () => true,
      hostControl: async (c) => void (c.kind === 'text' && pasted.push(c.text)),
      fetch: async (url, init) => {
        calls.push({
          url: String(url),
          body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
        });
        expect(init?.redirect).toBe('error');
        return new Response(JSON.stringify({ ok: !fail }));
      },
    });
    await expect(ctrl.execute({ kind: 'button', button: 'software-keyboard' })).rejects.toThrow(
      'keyboard'
    );
    await ctrl.execute({ kind: 'button', button: 'volume-up' });
    await ctrl.execute({ kind: 'rotate', direction: 'left' });
    expect(ctrl.rotation()).toBe(270);
    fail = true;
    await expect(ctrl.execute({ kind: 'rotate', direction: 'right' })).rejects.toThrow();
    expect(ctrl.rotation()).toBe(270);
    fail = false;
    await ctrl.execute({ kind: 'rotate', direction: 'right' });
    expect(ctrl.rotation()).toBe(0);
    await ctrl.execute({ kind: 'appearance', appearance: 'dark' });
    await ctrl.execute({ kind: 'open-url', url: 'demo://route?token=synthetic' });
    await ctrl.execute({ kind: 'shake' });
    await ctrl.execute({ kind: 'text', text: '你好 🌏' });
    expect(pasted).toEqual(['你好 🌏']);
    expect(calls.map((c) => c.url)).toEqual([
      'http://127.0.0.1:1234/simulators/dev/input',
      'http://127.0.0.1:1234/simulators/dev/orientation?value=landscape-right',
      'http://127.0.0.1:1234/simulators/dev/orientation?value=portrait',
      'http://127.0.0.1:1234/simulators/dev/orientation?value=portrait',
      'http://127.0.0.1:1234/simulators/dev/input',
    ]);
    expect(calls[4]?.body).toEqual({
      type: 'key',
      code: 'KeyV',
      modifiers: ['command'],
      duration: 0,
    });

    let orient = 'landscape-left',
      rejectReset = false,
      kbReady = false;
    const initCtrl = () =>
      createSimulatorDeviceControls({
        udid: 'dev',
        port: 1234,
        softwareKeyboard: true,
        signal: new AbortController().signal,
        active: () => true,
        hostControl: async (c) => void (c.kind === 'prepare-keyboard' && (kbReady = true)),
        fetch: async (u) => {
          expect(kbReady).toBe(true);
          if (rejectReset) return new Response('{"ok":false}');
          orient = new URL(String(u)).searchParams.get('value') ?? '';
          return new Response('{"ok":true}');
        },
      });
    const first = initCtrl();
    await first.initialize();
    await first.execute({ kind: 'rotate', direction: 'right' });
    expect(orient).toBe('landscape-left');
    const next = initCtrl();
    rejectReset = true;
    await expect(next.initialize()).rejects.toThrow();
    rejectReset = false;
    await next.initialize();
    expect([orient, next.rotation()]).toEqual(['portrait', 0]);
  });

  it('routes guest buttons, fences revoked/oversized replies, and validates schemas & exteriors', async () => {
    let active = false,
      rejectWrite = true;
    const calls: string[] = [];
    const ctrl = createSimulatorDeviceControls({
      udid: 'dev',
      port: 1234,
      signal: new AbortController().signal,
      active: () => active,
      hostControl: async () => {
        if (rejectWrite) throw Error('write');
        active = false;
      },
      fetch: async (u) => (calls.push(String(u)), new Response('x'.repeat(65537))),
    });
    await expect(ctrl.execute({ kind: 'button', button: 'volume-up' })).rejects.toThrow();
    expect(calls).toEqual([]);
    active = true;
    await expect(ctrl.execute({ kind: 'button', button: 'volume-up' })).rejects.toThrow(
      'too large'
    );
    calls.length = 0;
    await expect(ctrl.execute({ kind: 'text', text: 's' })).rejects.toThrow();
    rejectWrite = false;
    await expect(ctrl.execute({ kind: 'text', text: 's' })).rejects.toThrow();
    expect(calls).toEqual([]);
    for (const bad of [
      { kind: 'button', button: 'volume-up', udid: 'other' },
      { kind: 'install', path: '/tmp/a' },
      { kind: 'text', text: 'x'.repeat(16001) },
      ...['javascript:1', 'file:///etc/passwd', 'data:text/html,x', 'https://a/\nb'].map((url) => ({
        kind: 'open-url',
        url,
      })),
    ])
      expect(IosSimulatorDeviceControlSchema.safeParse(bad).success).toBe(false);

    const applied: string[] = [];
    let gAct = true,
      rev = false;
    const gCtrl = createSimulatorDeviceControls({
      udid: 'dev',
      port: 1234,
      signal: new AbortController().signal,
      active: () => gAct,
      fetch: async () => {
        throw Error('forbidden');
      },
      hostControl: async (c) => {
        if (c.kind !== 'button') throw Error('unexpected');
        applied.push(c.button);
        if (rev) gAct = false;
      },
    });
    for (const button of ['home', 'app-switcher', 'lock'] as const)
      await gCtrl.execute({ kind: 'button', button });
    rev = true;
    await expect(gCtrl.execute({ kind: 'button', button: 'home' })).rejects.toThrow();
    await expect(gCtrl.execute({ kind: 'button', button: 'lock' })).rejects.toThrow();
    expect(applied).toEqual(['home', 'app-switcher', 'lock', 'home']);

    const def = {
      screen: {
        viewport: { width: 429, height: 888 },
        rect: { x: 18, y: 18, width: 393, height: 852 },
        clipRadius: 57,
        buttonMargins: { left: 9, right: 9, top: 0, bottom: 0 },
        bezelImage: { rest: 'https://evil.invalid/a' },
      },
      buttons: [
        {
          envelope: { type: 'button', button: 'power' },
          box: { leftPct: 96, topPct: 30, widthPct: 3, heightPct: 10 },
        },
      ],
    };
    const png = Buffer.alloc(24);
    png.set([137, 80, 78, 71, 13, 10, 26, 10]);
    png.write('IHDR', 12);
    png.writeUInt32BE(447, 16);
    png.writeUInt32BE(888, 20);
    const paths: string[] = [];
    const eOpts = {
      port: 1234,
      udid: 'owned',
      signal: new AbortController().signal,
      active: () => true,
    };
    const ext = await readSimulatorExterior({
      ...eOpts,
      fetch: async (i) => {
        const p = new URL(String(i)).pathname;
        paths.push(p);
        return p.endsWith('definition.json')
          ? new Response(JSON.stringify(def))
          : new Response(png);
      },
    });
    expect(paths).toEqual(['/simulators/owned/definition.json', '/simulators/owned/bezel.png']);
    expect(ext.geometry).toMatchObject({
      width: 447,
      height: 888,
      screen: { x: 27, y: 18, width: 393, height: 852, radius: 57 },
      buttons: [{ button: 'lock' }],
    });
    await expect(
      readSimulatorExterior({
        ...eOpts,
        fetch: async (i) =>
          String(i).endsWith('definition.json')
            ? new Response(JSON.stringify(def))
            : new Response(new Uint8Array(4 * 1024 * 1024 + 1)),
      })
    ).rejects.toThrow('too large');
    let eAct = true;
    await expect(
      readSimulatorExterior({
        ...eOpts,
        active: () => eAct,
        fetch: async () => ((eAct = false), new Response(JSON.stringify(def))),
      })
    ).rejects.toThrow('unavailable');

    const layout = JSON.stringify({
      composite: { width: 447, height: 888 },
      screen: { x: 27, y: 18, width: 393, height: 852 },
      innerCornerRadius: 57,
    });
    expect(parseIdleSimulatorExterior(layout, png)).toMatchObject({
      geometry: { width: 447, height: 888, buttons: [] },
      pngBase64: png.toString('base64'),
    });
    expect(() => parseIdleSimulatorExterior(layout, Buffer.alloc(256 * 1024 + 1))).toThrow();
    expect(() => parseIdleSimulatorExterior(layout.replace('393', '500'), png)).toThrow();
  });
});
