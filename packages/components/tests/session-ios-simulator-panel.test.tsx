// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getMachineRoomId,
  type AndroidEmulatorCommand,
  type AndroidEmulatorDevice,
  type AndroidEmulatorPreview,
  type IosSimulatorCommand,
  type IosSimulatorDevice,
  type IosSimulatorPreview,
  type IosSimulatorResponse,
  type MachineId,
  type MachineMeta,
  type SessionId,
  type WorkspaceId,
} from '@lody/shared';
import { runtimeAtom, userAtom, type WorkspaceRuntime } from '../src/atoms';
import { machineMetaCacheAtom } from '../src/atoms/doc-meta';
import { localProbeResultAtom } from '../src/atoms/local-probe';
import { lodyPresenceSyncStateAtom } from '../src/atoms/presence';
import { PopupWindowShell } from '../src/lib/popup-window-portal';
import { saveBytesAsFile } from '../src/lib/download-file';
import { toast } from '../src/lib/toast';
import { writeIosSimulatorSelectedDevice } from '../src/lib/ios-simulator/ios-simulator-model';
import { clearAllDevicePreviewCaches } from '../src/components/sessions/ios-simulator/device-preview-cache';
import { SessionDevicePreviewPanel } from '../src/components/sessions/ios-simulator/session-ios-simulator-panel';

const { lookupEn } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require('node:fs') as typeof import('node:fs');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const path = require('node:path') as typeof import('node:path');
  const en = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, '../../../locales/en.json'), 'utf8')
  ) as Record<string, string>;
  return { lookupEn: (key: string): string | undefined => en[key] };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, fb?: string | Record<string, unknown>, v?: Record<string, unknown>) => {
      const vars = typeof fb === 'object' ? fb : v;
      const tmpl = typeof fb === 'string' ? fb : (lookupEn(k) ?? k);
      return tmpl.replace(/\{\{(\w+)\}\}/g, (p, key: string) =>
        vars?.[key] !== undefined ? String(vars[key]) : p
      );
    },
  }),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../src/lib/download-file', () => ({
  saveBytesAsFile: vi.fn(async () => ({ saved: true })),
}));

const MACHINE = 'mac-studio' as MachineId;
const SESSION = { id: 'session-sim' as SessionId, machineId: MACHINE };
const WORKSPACE = 'workspace-sim' as WorkspaceId;
const VIEWER_ORIGIN = 'https://viewer.example';
const VIEWER_URL = `${VIEWER_ORIGIN}/stream?capability=secret-capability`;
const IOS_18 = 'com.apple.CoreSimulator.SimRuntime.iOS-18-2';

const macMeta = (caps?: Record<string, number>, os: MachineMeta['os'] = 'darwin'): MachineMeta => ({
  id: MACHINE,
  name: 'Studio',
  cliVersion: '9.9.9',
  os,
  sessions: [],
  protocolCapabilities: caps,
});
const device = (o: Partial<IosSimulatorDevice> & { udid: string }): IosSimulatorDevice => ({
  name: o.udid,
  runtime: IOS_18,
  deviceType: 'com.apple.CoreSimulator.SimDeviceType.iPhone-16',
  state: 'Shutdown',
  available: true,
  occupancy: 'available',
  ...o,
});
const androidDevice = (o: Partial<AndroidEmulatorDevice> = {}): AndroidEmulatorDevice => ({
  id: 'Pixel_A',
  name: 'Pixel A',
  runtime: 'Android',
  deviceType: 'AVD',
  state: 'Booted',
  available: true,
  occupancy: 'available',
  ...o,
});
const makeAndroidControl =
  (opts: {
    devices?: AndroidEmulatorDevice[];
    onCommand?: (sid: string, cmd: AndroidEmulatorCommand) => AndroidEmulatorPreview | undefined;
  }): WorkspaceRuntime['requestAndroidEmulatorControl'] =>
  async ({ sessionId, command }) => ({
    type: 'android-emulator/control_response',
    sessionId,
    success: true,
    devices: command.action === 'list' ? (opts.devices ?? [androidDevice()]) : undefined,
    preview: opts.onCommand?.(sessionId, command),
  });
const answer = (f: Partial<IosSimulatorResponse> = {}): IosSimulatorResponse => ({
  type: 'ios-simulator/control_response',
  sessionId: SESSION.id,
  success: true,
  ...f,
});
const preview = (f: Partial<IosSimulatorPreview> & Pick<IosSimulatorPreview, 'phase'>) => ({
  operationId: 'op-1',
  udid: 'phone',
  transport: 'remote' as const,
  ...f,
});
const CONTROLS_META = macMeta({ iosSimulator: 1, iosSimulatorControls: 1 });
const READY = preview({ phase: 'ready', viewerUrl: VIEWER_URL, transport: 'local' });

const makePng = (w?: number, h?: number) => {
  const b = new Uint8Array(w && h ? 24 : 16);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (w && h) {
    b.set([73, 72, 68, 82], 12);
    const v = new DataView(b.buffer);
    v.setUint32(16, w);
    v.setUint32(20, h);
  }
  return b.buffer;
};

class MockPort extends EventTarget {
  onmessage: ((e: MessageEvent) => void) | null = null;
  peer?: MockPort;
  closed = false;
  postMessage(data: unknown) {
    if (this.closed || this.peer?.closed) return;
    const e = new MessageEvent('message', { data });
    this.peer?.onmessage?.(e);
    this.peer?.dispatchEvent(e);
  }
  close() {
    this.closed = true;
  }
}
const stubMessageChannel = () =>
  vi.stubGlobal(
    'MessageChannel',
    class {
      port1 = new MockPort();
      port2 = new MockPort();
      constructor() {
        this.port1.peer = this.port2;
        this.port2.peer = this.port1;
      }
    }
  );

function createFakeMachine(initial: {
  devices: IosSimulatorDevice[];
  preview?: IosSimulatorPreview;
  list?: IosSimulatorResponse;
}) {
  const commands: IosSimulatorCommand[] = [];
  const st = { preview: initial.preview, list: initial.list };
  const pending: Array<(r: IosSimulatorResponse) => void> = [];
  const requestIosSimulatorControl = async ({ command }: { command: IosSimulatorCommand }) => {
    commands.push(command);
    if (command.action === 'list') return st.list ?? answer({ devices: initial.devices });
    if (command.action === 'status')
      return answer({
        preview:
          !command.operationId || command.operationId === st.preview?.operationId
            ? st.preview
            : undefined,
      });
    return new Promise<IosSimulatorResponse>((r) => pending.push(r));
  };
  return {
    commands,
    requestIosSimulatorControl,
    setPreview: (next: IosSimulatorPreview | undefined) => {
      st.preview = next;
    },
    answerNext: async (res: IosSimulatorResponse) => {
      await act(async () => {
        pending.shift()?.(res);
        await Promise.resolve();
      });
      await flush();
    },
  };
}

const testDom = (globalThis as unknown as { jsdom: { reconfigure(o: { url: string }): void } })
  .jsdom;
const initialTestUrl = window.location.href;
let root: Root | undefined;
let container: HTMLDivElement | undefined;
const unmountPanel = () => {
  act(() => root?.unmount());
  root = undefined;
  container?.remove();
  container = undefined;
};

afterEach(() => {
  unmountPanel();
  testDom.reconfigure({ url: initialTestUrl });
  clearAllDevicePreviewCaches();
  window.localStorage.clear();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function flush() {
  for (let i = 0; i < 5; i += 1)
    await act(async () => {
      await Promise.resolve();
    });
}
async function dispatchMsg(
  data: unknown,
  source: MessageEventSource | null,
  origin = VIEWER_ORIGIN
) {
  await act(async () => {
    window.dispatchEvent(new MessageEvent('message', { data, source, origin }));
  });
  await flush();
}

async function renderPanel(opts: {
  popup?: Window;
  machine?: ReturnType<typeof createFakeMachine>;
  iosControl?: WorkspaceRuntime['requestIosSimulatorControl'];
  androidControl?: WorkspaceRuntime['requestAndroidEmulatorControl'];
  platform?: 'ios' | 'android';
  contentMode?: 'plaintext' | 'e2ee';
  protectedCodeCollabRole?: 'read' | 'write';
  meta?: MachineMeta;
  presence?: 'synced' | 'idle';
  localMachine?: boolean;
  onAttachScreenshot?: (file: File) => boolean;
  controlsLayout?: 'toolbar' | 'menu';
  session?: typeof SESSION;
}) {
  const store = createStore();
  store.set(userAtom, { id: 'user-1', name: 'Sim User', email: 'sim@example.com' } as never);
  store.set(runtimeAtom, {
    workspaceId: WORKSPACE,
    workspaceSlug: 'sim',
    contentMode: opts.contentMode,
    protectedCodeCollabRole: opts.protectedCodeCollabRole
      ? {
          get: () => opts.protectedCodeCollabRole!,
          subscribe: () => () => {},
        }
      : undefined,
    requestIosSimulatorControl: opts.iosControl ?? opts.machine?.requestIosSimulatorControl,
    requestAndroidEmulatorControl: opts.androidControl,
  } as unknown as WorkspaceRuntime);
  store.set(machineMetaCacheAtom, {
    [getMachineRoomId(MACHINE)]: opts.meta ?? macMeta({ iosSimulator: 1 }),
  });
  store.set(lodyPresenceSyncStateAtom, opts.presence ?? 'idle');
  if (opts.localMachine) store.set(localProbeResultAtom, { machineId: MACHINE } as never);
  const owner = opts.popup?.document ?? document;
  container = owner.createElement('div');
  owner.body.appendChild(container);
  root = createRoot(container);
  let curSession = opts.session ?? SESSION;
  const render = async (active: boolean, session = curSession) => {
    curSession = session;
    await act(async () => {
      const panel = createElement(SessionDevicePreviewPanel, {
        platform: opts.platform,
        session,
        active,
        onAttachScreenshot: opts.onAttachScreenshot,
        controlsLayout: opts.controlsLayout,
      });
      root?.render(
        <Provider store={store}>
          {opts.popup ? (
            <PopupWindowShell title="Simulator" target={{ host: 'browser', popup: opts.popup }}>
              {panel}
            </PopupWindowShell>
          ) : (
            panel
          )}
        </Provider>
      );
    });
    await flush();
  };
  await render(true);
  return { render };
}

const text = () => container?.textContent ?? '';
const labelled = (l: string) =>
  document.body.querySelector<HTMLButtonElement>(`[aria-label="${l}"]`);
const turnsOf = () =>
  container?.querySelector('[data-testid="ios-simulator-device"]')?.getAttribute('data-turns');
const menuItem = (l: string) =>
  [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    (i) => i.textContent?.trim() === l
  );
const button = (l: string): HTMLButtonElement => {
  const m = [...(container?.querySelectorAll('button') ?? [])].find(
    (c) => c.textContent?.trim() === l
  );
  if (!m) throw new Error(`No button "${l}" in: ${text()}`);
  return m as HTMLButtonElement;
};
const click = async (l: string) => {
  await act(async () => {
    button(l).click();
  });
  await flush();
};
const advance = async (ms: number) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
  await flush();
};

class TestPointerEvent extends MouseEvent {
  readonly pointerType: string;
  constructor(type: string, init: MouseEventInit & { pointerType?: string } = {}) {
    super(type, init);
    this.pointerType = init.pointerType ?? '';
  }
}
async function pointerClick(el: Element) {
  await act(async () => {
    const p = { bubbles: true, cancelable: true, pointerType: 'mouse', button: 0, detail: 1 };
    for (const ev of ['pointermove', 'pointerdown', 'mousedown'] as const)
      el.dispatchEvent(new (ev === 'mousedown' ? MouseEvent : PointerEvent)(ev, p));
    if (el instanceof HTMLElement) el.focus();
    el.dispatchEvent(new PointerEvent('pointerup', p));
    el.dispatchEvent(new MouseEvent('mouseup', p));
    (el as HTMLElement).click();
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  await flush();
}
async function until<T>(find: () => T | null | undefined, what: string): Promise<T> {
  for (let i = 0; i < 30; i += 1) {
    const found = find();
    if (found) return found;
    await act(async () => {
      await new Promise((r) => requestAnimationFrame(r));
    });
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function connectControlViewer() {
  const frame = container!.querySelector('iframe')!;
  const requests: Array<{
    type: string;
    operationId: string;
    requestId: string;
    control: unknown;
  }> = [];
  vi.spyOn(frame.contentWindow!, 'postMessage').mockImplementation(
    (m: (typeof requests)[number]) => {
      if (m.type === 'lody:ios-simulator:control') requests.push(m);
    }
  );
  await act(async () => {
    frame.dispatchEvent(new Event('load'));
  });
  const reply = (
    f: Record<string, unknown> = {},
    src: MessageEventSource | null = frame.contentWindow,
    origin = VIEWER_ORIGIN
  ) =>
    dispatchMsg(
      { ...requests.at(-1), type: 'lody:ios-simulator:control-result', success: true, ...f },
      src,
      origin
    );
  return { frame, requests, reply };
}

it.each([false, true])(
  'encrypted Android previews load on local and remote machines (local=%s)',
  async (localMachine) => {
    await renderPanel({
      platform: 'android',
      contentMode: 'e2ee',
      localMachine,
      meta: macMeta({ androidEmulator: 1 }),
      androidControl: makeAndroidControl({}),
    });
    expect(text()).toContain('Pixel A');
    const disclosure = container?.querySelector('[data-testid="device-preview-tunnel-disclosure"]');
    if (localMachine) expect(disclosure).toBeNull();
    else expect(disclosure?.textContent).toContain('not end-to-end encrypted');
  }
);

it.each(['ios', 'android'] as const)(
  'blocks E2EE guest read-only access and hides tunnel disclosure for %s preview',
  async (platform) => {
    const iosControl = vi.fn(async () => answer());
    const androidControl = vi.fn(makeAndroidControl({}));
    await renderPanel({
      platform,
      contentMode: 'e2ee',
      protectedCodeCollabRole: 'read',
      meta: macMeta(platform === 'ios' ? { iosSimulator: 1 } : { androidEmulator: 1 }),
      iosControl,
      androidControl,
    });
    expect(text()).toContain('cannot create, renew or revoke remote previews');
    expect(container?.querySelector('[data-testid="device-preview-tunnel-disclosure"]')).toBeNull();
    expect(iosControl).not.toHaveBeenCalled();
    expect(androidControl).not.toHaveBeenCalled();
  }
);

describe('SessionIosSimulatorPanel', () => {
  it('discovers agent replacements on reopen and agent starts via Refresh', async () => {
    const m = createFakeMachine({
      devices: [device({ udid: 'phone' }), device({ udid: 'tablet', deviceType: 'iPad' })],
    });
    const { render } = await renderPanel({ machine: m });
    await click('Start and preview');
    await m.answerNext(answer({ preview: preview({ phase: 'ready', viewerUrl: VIEWER_URL }) }));
    expect(container?.querySelector('iframe')?.src).toBe(VIEWER_URL);
    await render(false);
    m.setPreview(
      preview({
        operationId: 'agent-op',
        udid: 'tablet',
        phase: 'ready',
        viewerUrl: `${VIEWER_ORIGIN}/replacement`,
      })
    );
    await render(true);
    expect(container?.querySelector('iframe')?.src).toBe(`${VIEWER_ORIGIN}/replacement`);
    expect(m.commands.at(-1)).toEqual({ action: 'status', operationId: undefined });
    unmountPanel();

    const idle = createFakeMachine({ devices: [device({ udid: 'phone' })] });
    await renderPanel({ machine: idle });
    idle.setPreview(preview({ operationId: 'agent-op', phase: 'ready', viewerUrl: VIEWER_URL }));
    await act(async () => {
      container?.querySelector<HTMLButtonElement>('button[aria-label="Simulator"]')?.click();
    });
    await flush();
    await act(async () => {
      document.querySelector<HTMLButtonElement>('button[aria-label="Refresh simulators"]')?.click();
    });
    await flush();
    expect(container?.querySelector('iframe')?.src).toBe(VIEWER_URL);
  });

  it('blocks outdated Macs and offline remotes without RPC, while keeping local machines direct', async () => {
    const old = createFakeMachine({ devices: [device({ udid: 'a' })] });
    await renderPanel({ machine: old, meta: macMeta() });
    expect(text()).toContain('Update Lody on Studio');
    expect(old.commands).toEqual([]);
    unmountPanel();

    const offline = createFakeMachine({ devices: [device({ udid: 'a' })] });
    await renderPanel({ machine: offline, presence: 'synced' });
    expect(text()).toContain('Studio is offline');
    expect(offline.commands).toEqual([]);
    unmountPanel();

    const local = createFakeMachine({
      devices: [device({ udid: 'phone', name: 'iPhone 16', state: 'Booted' })],
    });
    await renderPanel({ machine: local, presence: 'synced', localMachine: true });
    expect(text()).not.toContain('offline');
    expect(text()).toContain('iPhone 16');
    expect(local.commands).toContainEqual({ action: 'list' });
  });

  it('greets the viewer at its exact origin, trusts only that frame, and syncs document visibility', async () => {
    const m = createFakeMachine({
      devices: [device({ udid: 'phone', state: 'Booted', occupancy: 'this-session' })],
      preview: READY,
    });
    const { render } = await renderPanel({ machine: m });
    const frame = container!.querySelector('iframe')!;
    const posted: Array<[unknown, string]> = [];
    vi.spyOn(frame.contentWindow!, 'postMessage').mockImplementation(((msg: unknown, o: string) =>
      posted.push([msg, o])) as never);
    await act(async () => {
      frame.dispatchEvent(new Event('load'));
    });
    expect(posted).toEqual([
      [
        {
          type: 'lody:ios-simulator:init',
          operationId: 'op-1',
          visible: true,
          rotateWithDevice: true,
        },
        VIEWER_ORIGIN,
      ],
    ]);

    const dropped = {
      type: 'lody:ios-simulator:state',
      operationId: 'op-1',
      state: 'disconnected',
    };
    await dispatchMsg(dropped, window);
    await dispatchMsg(dropped, frame.contentWindow, 'https://wrong.example');
    await dispatchMsg({ ...dropped, operationId: 'stale' }, frame.contentWindow);
    expect(text()).not.toContain('lost its connection');
    await dispatchMsg(dropped, frame.contentWindow);
    expect(text()).toContain('The viewer lost its connection.');

    const beforeHide = posted.length;
    await render(false);
    expect(container?.querySelector('iframe')).toBe(frame);
    expect(posted.length).toBe(beforeHide);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(posted.at(-1)).toEqual([
      { type: 'lody:ios-simulator:visibility', operationId: 'op-1', visible: false },
      VIEWER_ORIGIN,
    ]);
  });

  it('cancels exact operation and refuses occupied takeover', async () => {
    const m = createFakeMachine({
      devices: [device({ udid: 'phone', name: 'iPhone 16', state: 'Booted' })],
      preview: preview({ phase: 'connecting', operationId: 'op-9' }),
    });
    await renderPanel({ machine: m });
    expect(text()).toContain('Connecting the viewer');
    await click('Cancel');
    expect(m.commands).toContainEqual({ action: 'stop', operationId: 'op-9' });
    await m.answerNext(answer({ preview: preview({ phase: 'closed', operationId: 'op-9' }) }));
    expect(button('Preview').disabled).toBe(false);
    unmountPanel();
    clearAllDevicePreviewCaches();

    const taken = createFakeMachine({
      devices: [
        device({ udid: 'free', name: 'iPhone 16', state: 'Booted' }),
        device({
          udid: 'taken',
          name: 'iPhone 16 Pro',
          state: 'Booted',
          occupancy: 'other-session',
        }),
      ],
    });
    writeIosSimulatorSelectedDevice(
      { accountId: 'user-1', workspaceId: WORKSPACE, machineId: MACHINE, sessionId: SESSION.id },
      'taken'
    );
    await renderPanel({ machine: taken });
    expect(text()).toContain('Another session is using this simulator');
    expect(() => button('Preview')).toThrow();
    expect(() => button('Start and preview')).toThrow();
  });

  it('copies redacted Xcode diagnostics from a detached simulator', async ({ onTestFinished }) => {
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    onTestFinished(() => frame.remove());
    const popup = frame.contentWindow!;
    let copied = '';
    Object.defineProperty(popup.navigator, 'clipboard', {
      value: {
        writeText: async (value: string) => {
          copied = value;
        },
      },
    });
    const noXcode = createFakeMachine({
      devices: [],
      list: answer({
        success: false,
        error: 'environment',
        message: 'xcrun failed at /Users/alice/Library via https://relay.example/?token=abc',
      }),
    });
    await renderPanel({ machine: noXcode, popup });
    expect(text()).toContain('Xcode isn’t set up on Studio');
    expect(text()).not.toContain('relay.example');
    expect(text()).not.toContain('alice');
    await click('Copy diagnostics');
    expect(copied).toContain('error=environment');
    expect(copied).not.toContain('alice');
    expect(copied).not.toContain('relay.example');
  });

  it('renders localized generic copy for failed and unknown simulator errors without leaking i18n keys', async () => {
    const failedPreview = createFakeMachine({
      devices: [device({ udid: 'phone', name: 'iPhone 16', state: 'Booted' })],
      preview: preview({ phase: 'failed', message: 'simctl io exited with status 1' }),
    });
    await renderPanel({ machine: failedPreview });
    expect(text()).toContain('The preview stopped with an error');
    expect(text()).toContain('Try again, or copy the diagnostics for a bug report.');
    expect(text()).toContain('simctl io exited with status 1');
    expect(text()).not.toContain('sessions.iosSimulator.error.');
    unmountPanel();
    clearAllDevicePreviewCaches();

    const unknownCatalog = createFakeMachine({
      devices: [],
      list: answer({
        success: false,
        // Simulate an unrecognized runtime error code from a newer daemon.
        error: 'unexpected-code' as NonNullable<IosSimulatorResponse['error']>,
        message: 'Unexpected daemon failure',
      }),
    });
    await renderPanel({ machine: unknownCatalog });
    expect(text()).toContain('The preview stopped with an error');
    expect(text()).toContain('Try again, or copy the diagnostics for a bug report.');
    expect(text()).not.toContain('sessions.iosSimulator.error.');
  });
});

describe('SessionIosSimulatorPanel controls', () => {
  it('toggles software keyboard, turns only on viewer rotation authority, and enforces spoof/timeout/serialization', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const m = createFakeMachine({
      devices: [device({ udid: 'phone', state: 'Booted', occupancy: 'this-session' })],
      preview: READY,
    });
    await renderPanel({ machine: m, meta: macMeta({ iosSimulator: 1, iosSimulatorControls: 2 }) });
    const v = await connectControlViewer();

    const kb = labelled('Show/hide simulator keyboard')!;
    await act(async () => kb.click());
    expect(v.requests.at(-1)?.control).toEqual({ kind: 'button', button: 'software-keyboard' });
    expect(kb.disabled).toBe(true);
    await v.reply({ success: false, error: 'unavailable' });
    expect(kb.disabled).toBe(false);
    expect(kb.hasAttribute('aria-pressed')).toBe(false);

    expect(turnsOf()).toBe('0');
    await act(async () => labelled('Rotate left')?.click());
    await v.reply({ success: false, error: 'failed' });
    expect(turnsOf()).toBe('0');
    expect(vi.mocked(toast.error)).toHaveBeenCalled();
    await act(async () => labelled('Rotate left')?.click());
    await dispatchMsg(
      {
        type: 'lody:ios-simulator:state',
        operationId: 'op-1',
        state: 'ready',
        width: 2000,
        height: 1200,
        rotation: 270,
      },
      v.frame.contentWindow
    );
    expect(turnsOf()).toBe('3');
    await v.reply();
    expect(turnsOf()).toBe('3');

    await act(async () => labelled('Home')?.click());
    expect(labelled('Home')?.disabled).toBe(true);
    await v.reply({}, window);
    await v.reply({}, v.frame.contentWindow, 'https://wrong.example');
    await v.reply({ operationId: 'old-operation' });
    await v.reply({ requestId: 'other-request' });
    const countBefore = v.requests.length;
    await act(async () => labelled('Shake')?.click());
    expect(v.requests).toHaveLength(countBefore);
    await v.reply();
    expect(labelled('Home')?.disabled).toBe(false);
    await act(async () => labelled('Home')?.click());
    await advance(15_000);
    expect(labelled('Home')?.disabled).toBe(false);
    expect(vi.mocked(toast.error)).toHaveBeenCalledWith('The simulator didn’t respond. Try again.');
  });

  it('uses authenticated DeviceKit pixels, revokes object URL, and disables unsupported/legacy controls', async () => {
    const create = vi.fn(() => 'blob:devicekit');
    const revoke = vi.fn();
    const OriginalURL = URL;
    vi.stubGlobal(
      'URL',
      class extends OriginalURL {
        static createObjectURL = create;
        static revokeObjectURL = revoke;
      }
    );
    const m = createFakeMachine({
      devices: [
        device({
          udid: 'phone',
          name: 'iPhone 15',
          deviceType: 'com.apple.CoreSimulator.SimDeviceType.iPhone-15',
          state: 'Booted',
          occupancy: 'this-session',
        }),
      ],
      preview: READY,
    });
    await renderPanel({ machine: m, meta: CONTROLS_META });
    expect(labelled('Show/hide simulator keyboard')?.disabled).toBe(true);
    expect(labelled('Action button')?.disabled).toBe(true);
    expect(labelled('Volume up')?.disabled).toBe(false);
    const v = await connectControlViewer();
    const data = {
      type: 'lody:ios-simulator:exterior',
      operationId: 'op-1',
      geometry: {
        width: 440,
        height: 900,
        screen: { x: 20, y: 20, width: 400, height: 860, radius: 40 },
        buttons: [],
      },
      png: makePng(440, 900),
    };
    await dispatchMsg(data, window);
    await dispatchMsg({ ...data, operationId: 'wrong' }, v.frame.contentWindow);
    expect(create).not.toHaveBeenCalled();
    await dispatchMsg(data, v.frame.contentWindow);
    expect(container?.querySelector('img')?.getAttribute('src')).toBe('blob:devicekit');
    unmountPanel();
    expect(revoke).toHaveBeenCalledWith('blob:devicekit');

    const old = createFakeMachine({
      devices: [device({ udid: 'phone', state: 'Booted', occupancy: 'this-session' })],
      preview: READY,
    });
    await renderPanel({ machine: old, meta: macMeta({ iosSimulator: 1 }) });
    expect(text()).toContain('Update Lody on Studio to use simulator controls');
    expect(labelled('Home')).toBeNull();
    expect(container?.querySelector('[data-hardware-button="side"]')).toBeNull();
    expect(old.commands.every((c) => c.action === 'list' || c.action === 'status')).toBe(true);
  });

  it('opens a deep link only after submission and blocks executable schemes', async () => {
    vi.stubGlobal('PointerEvent', TestPointerEvent);
    const m = createFakeMachine({
      devices: [device({ udid: 'phone', state: 'Booted', occupancy: 'this-session' })],
      preview: READY,
    });
    await renderPanel({ machine: m, meta: CONTROLS_META });
    const v = await connectControlViewer();
    await pointerClick(labelled('Open URL or deep link…')!);
    const input = await until(
      () => document.body.querySelector<HTMLInputElement>('input[inputmode="url"]'),
      'URL field'
    );
    const submit = () =>
      [...document.body.querySelectorAll<HTMLButtonElement>('button[type="submit"]')].find(
        (c) => c.textContent?.trim() === 'Open'
      )!;
    const setVal = async (val: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, val);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    await setVal('javascript:alert(1)');
    await act(async () => submit().click());
    await flush();
    expect(document.body.textContent).toContain('That kind of link can’t be opened');
    expect(m.commands.every((c) => c.action === 'list' || c.action === 'status')).toBe(true);
    await setVal('myapp://orders/42');
    await act(async () => submit().click());
    await flush();
    expect(v.requests).toEqual([
      expect.objectContaining({
        operationId: 'op-1',
        control: { kind: 'open-url', url: 'myapp://orders/42' },
      }),
    ]);
    await v.reply();
  });

  it.each(['attach', 'save-error'])(
    'handles screenshot %s using only its own reply',
    async (mode) => {
      if (mode === 'save-error')
        vi.mocked(saveBytesAsFile).mockRejectedValueOnce(new Error('Share failed'));
      vi.stubGlobal('PointerEvent', TestPointerEvent);
      const attached: File[] = [];
      const m = createFakeMachine({
        devices: [
          device({
            udid: 'phone',
            name: 'iPhone 16 Pro',
            state: 'Booted',
            occupancy: 'this-session',
          }),
        ],
        preview: READY,
      });
      await renderPanel({
        machine: m,
        meta: CONTROLS_META,
        onAttachScreenshot: (f) => (attached.push(f), true),
      });
      const frame = container!.querySelector('iframe')!;
      const posted: Array<{ type: string; requestId?: string }> = [];
      vi.spyOn(frame.contentWindow!, 'postMessage').mockImplementation(((
        msg: (typeof posted)[number]
      ) => posted.push(msg)) as never);
      await act(async () => {
        frame.dispatchEvent(new Event('load'));
      });
      await pointerClick(labelled('Screenshot')!);
      await pointerClick(
        await until(
          () => menuItem(mode === 'attach' ? 'Attach screenshot to message' : 'Save screenshot'),
          'menu'
        )
      );
      const req = posted.find((x) => x.type === 'lody:ios-simulator:capture');
      expect(req).toMatchObject({ operationId: 'op-1' });
      const payload = (requestId: string) => ({
        type: 'lody:ios-simulator:capture-result',
        operationId: 'op-1',
        requestId,
        mimeType: 'image/png',
        data: makePng(),
      });
      await dispatchMsg(payload('someone-else'), frame.contentWindow);
      await dispatchMsg(payload(req!.requestId!), window);
      expect(attached).toEqual([]);
      await dispatchMsg(payload(req!.requestId!), frame.contentWindow);
      if (mode === 'attach') {
        expect(attached).toHaveLength(1);
        expect(attached[0]).toMatchObject({ type: 'image/png' });
        expect(attached[0]?.name).toMatch(/^iPhone 16 Pro .+\.png$/);
      } else {
        expect(attached).toEqual([]);
        expect(toast.error).toHaveBeenCalledWith('Could not download that file.');
        expect(labelled('Screenshot')?.hasAttribute('disabled')).toBe(false);
      }
      expect(m.commands.every((c) => c.action === 'list' || c.action === 'status')).toBe(true);
    }
  );
});

it.each(['null', 'file://'])(
  'binds desktop origin %s to a fresh port on every iframe load',
  async (origin) => {
    if (origin === 'file://')
      testDom.reconfigure({ url: 'file:///Applications/Lody.app/index.html' });
    vi.stubGlobal('origin', origin);
    stubMessageChannel();
    const m = createFakeMachine({ devices: [device({ udid: 'phone' })], preview: READY });
    const panel = await renderPanel({ machine: m, meta: CONTROLS_META });
    const frame = container!.querySelector('iframe')!;
    const ports: MockPort[] = [];
    vi.spyOn(frame.contentWindow!, 'postMessage').mockImplementation(((
      msg: unknown,
      target: string,
      transfer: MockPort[]
    ) => {
      expect(target).toBe(VIEWER_ORIGIN);
      expect(msg).toMatchObject({ type: 'lody:ios-simulator:init', operationId: 'op-1' });
      ports.push(transfer[0]!);
    }) as never);
    await act(async () => frame.dispatchEvent(new Event('load')));
    const port = ports[0]!;
    const ready = {
      type: 'lody:ios-simulator:state',
      operationId: 'op-1',
      state: 'ready',
      width: 2000,
      height: 1200,
      rotation: 90,
    };
    await dispatchMsg(ready, frame.contentWindow);
    await act(async () => port.postMessage({ ...ready, operationId: 'wrong' }));
    expect(turnsOf()).toBe('0');
    await act(async () => port.postMessage(ready));
    expect(turnsOf()).toBe('1');
    const requests: Record<string, unknown>[] = [];
    port.onmessage = (e) => requests.push(e.data);
    await act(async () => labelled('Home')?.click());
    expect(requests.at(-1)).toMatchObject({
      type: 'lody:ios-simulator:control',
      operationId: 'op-1',
      control: { kind: 'button', button: 'home' },
    });
    const reply = { ...requests.at(-1), type: 'lody:ios-simulator:control-result', success: true };
    await dispatchMsg(reply, frame.contentWindow);
    expect(labelled('Home')?.disabled).toBe(true);
    await act(async () => port.postMessage(reply));
    expect(labelled('Home')?.disabled).toBe(false);
    await act(async () => labelled('Home')?.click());
    await act(async () => frame.dispatchEvent(new Event('load')));
    expect(port.peer?.closed).toBe(true);
    expect(labelled('Home')?.disabled).toBe(false);
    await act(async () =>
      port.peer?.onmessage?.(new MessageEvent('message', { data: { ...ready, rotation: 270 } }))
    );
    expect(turnsOf()).toBe('1');
    const fresh = ports[1]!;
    fresh.onmessage = (e) => requests.push(e.data);
    const beforeHide = requests.length;
    await panel.render(false);
    expect(requests.length).toBe(beforeHide);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(requests.at(-1)).toMatchObject({
      type: 'lody:ios-simulator:visibility',
      visible: false,
    });
    unmountPanel();
    expect(fresh.peer?.closed).toBe(true);
  }
);

it('uses Android capability on Linux without touching iOS lifecycle', async () => {
  const m = createFakeMachine({ devices: [] });
  await renderPanel({
    machine: m,
    platform: 'android',
    localMachine: true,
    meta: macMeta({ androidEmulator: 1 }, 'linux'),
    androidControl: makeAndroidControl({ devices: [androidDevice({ state: 'Shutdown' })] }),
  });
  expect(text()).toContain('Pixel A');
  expect(text()).not.toContain('Xcode');
  expect(m.commands).toEqual([]);
});

it.each([
  { supported: false, local: true },
  { supported: true, local: true },
  { supported: true, local: false },
])(
  'starts at the connection quality and allows switching ($supported, local=$local)',
  async ({ supported, local }) => {
    let started: unknown;
    await renderPanel({
      platform: 'android',
      localMachine: local,
      meta: macMeta({ androidEmulator: 1, ...(supported ? { androidEmulatorQuality: 1 } : {}) }),
      androidControl: makeAndroidControl({
        onCommand: (_sid, cmd) =>
          cmd.action === 'start'
            ? ((started = cmd),
              {
                operationId: 'android-op',
                id: 'Pixel_A',
                phase: 'ready',
                transport: 'local',
                viewerUrl: VIEWER_URL,
              })
            : undefined,
      }),
    });
    const openQualityMenu = async () => {
      const more = container?.querySelector<HTMLButtonElement>(
        'button[aria-label="More controls"]'
      );
      if (!more) return null;
      await act(async () => {
        more.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
        more.click();
      });
      await flush();
      return [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    };
    expect(await openQualityMenu()).toBeNull();
    await click('Preview');
    expect(started).toEqual({
      action: 'start',
      id: 'Pixel_A',
      ...(supported ? { quality: local ? 'clear' : 'balanced' } : {}),
    });
    expect(container?.querySelector('iframe')?.getAttribute('src')).toBe(VIEWER_URL);
    expect(text()).not.toContain('Preview quality');
    if (supported) {
      const opt = (await openQualityMenu())?.find((i) => i.textContent === 'Data saver');
      expect(opt).toBeDefined();
      expect(document.body.textContent).toContain('Preview quality');
      await act(async () => opt?.click());
      await flush();
      expect(started).toEqual({ action: 'start', id: 'Pixel_A', quality: 'saver' });
      await click('Stop preview');
      expect(await openQualityMenu()).toBeNull();
      await click('Preview');
      expect(started).toEqual({
        action: 'start',
        id: 'Pixel_A',
        quality: local ? 'clear' : 'balanced',
      });
    } else expect(await openQualityMenu()).toBeNull();
  }
);

describe('SessionDevicePreviewPanel cache & shutdown', () => {
  it.each(['ios', 'android'] as const)(
    'keeps the live %s preview iframe and MessagePort alive across session switches until stopped',
    async (platform) => {
      testDom.reconfigure({ url: 'file:///app/index.html' });
      const proto = HTMLElement.prototype as HTMLElement & {
        moveBefore?: (n: Node, c: Node | null) => void;
      };
      const orig = proto.moveBefore;
      proto.moveBefore = function (n: Node, c: Node | null) {
        this.insertBefore(n, c);
      };
      stubMessageChannel();
      try {
        const sessionA = { id: 'session-a' as SessionId, machineId: MACHINE };
        const sessionB = { id: 'session-b' as SessionId, machineId: MACHINE };
        let activeA = true;
        const ports: MockPort[] = [];
        let initCount = 0;
        const { render } = await renderPanel({
          platform,
          session: sessionA,
          meta: macMeta({ iosSimulator: 1, iosSimulatorControls: 2, androidEmulator: 1 }),
          iosControl: async ({ sessionId, command }) => {
            if (command.action === 'stop' && sessionId === sessionA.id) {
              activeA = false;
              return answer({ sessionId });
            }
            return answer({
              sessionId,
              devices:
                command.action === 'list'
                  ? [device({ udid: 'phone', name: 'iPhone 16', state: 'Booted' })]
                  : undefined,
              preview:
                command.action !== 'list' && sessionId === sessionA.id && activeA
                  ? preview({ operationId: 'op-a', phase: 'ready', viewerUrl: VIEWER_URL })
                  : undefined,
            });
          },
          androidControl: makeAndroidControl({
            devices: [androidDevice({ id: 'Pixel_9', name: 'Pixel 9' })],
            onCommand: (sid, cmd) => {
              if (cmd.action === 'stop' && sid === sessionA.id) {
                activeA = false;
                return undefined;
              }
              return cmd.action !== 'list' && sid === sessionA.id && activeA
                ? {
                    operationId: 'op-a',
                    id: 'Pixel_9',
                    phase: 'ready',
                    viewerUrl: VIEWER_URL,
                    transport: 'remote',
                  }
                : undefined;
            },
          }),
        });
        const frameA = container!.querySelector('iframe')!;
        vi.spyOn(frameA.contentWindow!, 'postMessage').mockImplementation(((
          msg: unknown,
          _t: string,
          tr?: MockPort[]
        ) => {
          if ((msg as { type?: string })?.type === 'lody:ios-simulator:init') {
            initCount += 1;
            if (tr?.[0]) ports.push(tr[0]);
          }
        }) as never);
        await act(async () => frameA.dispatchEvent(new Event('load')));
        const portA = ports[0]!;
        await act(async () =>
          portA.postMessage({
            type: 'lody:ios-simulator:state',
            operationId: 'op-a',
            state: 'ready',
            width: 1179,
            height: 2556,
            rotation: 90,
          })
        );
        expect(turnsOf()).toBe('1');
        await render(true, sessionB);
        expect(container!.querySelector('iframe')).toBeNull();
        expect(frameA.isConnected).toBe(true);
        expect(portA.peer?.closed).not.toBe(true);
        await render(true, sessionA);
        expect(container!.querySelector('iframe')).toBe(frameA);
        expect(initCount).toBe(1);
        expect(turnsOf()).toBe('1');
        await click('Stop preview');
        expect(container!.querySelector('iframe')).toBeNull();
        expect(frameA.isConnected).toBe(false);
        expect(portA.peer?.closed).toBe(true);
      } finally {
        if (orig) proto.moveBefore = orig;
        else delete proto.moveBefore;
      }
    }
  );

  it.each(['ios', 'android'] as const)(
    'destroys cached %s preview iframe and MessagePort when demoted to E2EE guest',
    async (platform) => {
      testDom.reconfigure({ url: 'file:///app/index.html' });
      const proto = HTMLElement.prototype as HTMLElement & {
        moveBefore?: (n: Node, c: Node | null) => void;
      };
      const orig = proto.moveBefore;
      proto.moveBefore = function (n: Node, c: Node | null) {
        this.insertBefore(n, c);
      };
      stubMessageChannel();
      try {
        let role: 'write' | 'read' = 'write';
        const listeners = new Set<() => void>();
        const store = createStore();
        store.set(userAtom, { id: 'user-1', name: 'Sim User', email: 'sim@example.com' } as never);
        store.set(runtimeAtom, {
          workspaceId: WORKSPACE,
          workspaceSlug: 'sim',
          contentMode: 'e2ee',
          protectedCodeCollabRole: {
            get: () => role,
            subscribe: (listener: () => void) => {
              listeners.add(listener);
              return () => listeners.delete(listener);
            },
          },
          requestIosSimulatorControl: async ({ sessionId, command }) =>
            answer({
              sessionId,
              devices:
                command.action === 'list'
                  ? [device({ udid: 'phone', name: 'iPhone 16', state: 'Booted' })]
                  : undefined,
              preview:
                command.action !== 'list'
                  ? preview({ operationId: 'op-demote', phase: 'ready', viewerUrl: VIEWER_URL })
                  : undefined,
            }),
          requestAndroidEmulatorControl: makeAndroidControl({
            devices: [androidDevice({ id: 'Pixel_9', name: 'Pixel 9' })],
            onCommand: (_sid, cmd) =>
              cmd.action !== 'list'
                ? {
                    operationId: 'op-demote',
                    id: 'Pixel_9',
                    phase: 'ready',
                    viewerUrl: VIEWER_URL,
                    transport: 'remote',
                  }
                : undefined,
          }),
        } as unknown as WorkspaceRuntime);
        store.set(machineMetaCacheAtom, {
          [getMachineRoomId(MACHINE)]: macMeta({
            iosSimulator: 1,
            iosSimulatorControls: 2,
            androidEmulator: 1,
          }),
        });
        store.set(lodyPresenceSyncStateAtom, 'idle');
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
        await act(async () => {
          root?.render(
            <Provider store={store}>
              <SessionDevicePreviewPanel platform={platform} session={SESSION} active />
            </Provider>
          );
        });
        await flush();
        const frame = container.querySelector('iframe')!;
        const ports: MockPort[] = [];
        vi.spyOn(frame.contentWindow!, 'postMessage').mockImplementation(((
          msg: unknown,
          _t: string,
          tr?: MockPort[]
        ) => {
          if ((msg as { type?: string })?.type === 'lody:ios-simulator:init' && tr?.[0]) {
            ports.push(tr[0]);
          }
        }) as never);
        await act(async () => frame.dispatchEvent(new Event('load')));
        const port = ports[0]!;
        expect(frame.isConnected).toBe(true);
        expect(port.peer?.closed).not.toBe(true);

        await act(async () => {
          role = 'read';
          for (const listener of listeners) listener();
        });
        await flush();
        expect(container.querySelector('iframe')).toBeNull();
        expect(frame.isConnected).toBe(false);
        expect(port.peer?.closed).toBe(true);
        expect(text()).toContain('cannot create, renew or revoke remote previews');
      } finally {
        if (orig) proto.moveBefore = orig;
        else delete proto.moveBefore;
      }
    }
  );

  it('offers split Stop preview shutdown only when iosSimulatorShutdown is advertised', async () => {
    const m = createFakeMachine({
      devices: [device({ udid: 'dev-1', name: 'iPhone 16', state: 'Booted' })],
      preview: preview({
        phase: 'ready',
        udid: 'dev-1',
        operationId: 'op-shutdown',
        viewerUrl: VIEWER_URL,
      }),
    });
    await renderPanel({ machine: m, meta: macMeta({ iosSimulator: 1, iosSimulatorShutdown: 1 }) });
    const trigger = container!.querySelector<HTMLButtonElement>(
      '[data-testid="device-preview-disconnect-button-menu"]'
    );
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger?.click();
      await Promise.resolve();
    });
    const item = [...document.querySelectorAll('[role="menuitem"]')].find((n) =>
      n.textContent?.includes('Stop preview and shut down simulator')
    ) as HTMLElement;
    expect(item).toBeDefined();
    await act(async () => {
      item.click();
      await Promise.resolve();
    });
    expect(m.commands).toContainEqual({
      action: 'stop',
      operationId: 'op-shutdown',
      shutdownDevice: true,
    });
    unmountPanel();

    const legacy = createFakeMachine({
      devices: [device({ udid: 'dev-1', name: 'iPhone 16', state: 'Booted' })],
      preview: preview({
        phase: 'ready',
        udid: 'dev-1',
        operationId: 'op-legacy',
        viewerUrl: VIEWER_URL,
      }),
    });
    await renderPanel({ machine: legacy, meta: macMeta({ iosSimulator: 1 }) });
    expect(
      container!.querySelector('[data-testid="device-preview-disconnect-button"]')
    ).not.toBeNull();
    expect(
      container!.querySelector('[data-testid="device-preview-disconnect-button-menu"]')
    ).toBeNull();
  });
});
