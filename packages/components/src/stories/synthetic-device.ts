const PHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X)';

/** The app or a browser, on a computer or a phone. */
export type SyntheticDevice = 'mac' | 'windows' | 'browser' | 'iphone' | 'iphone-browser';

export const isSyntheticPhone = (device: SyntheticDevice) => device.startsWith('iphone');

/** Lets the app believe it runs there. For a story's `beforeEach`: it returns the way back. */
export function syntheticDevice(device: SyntheticDevice) {
  if (device === 'mac' || device === 'windows') {
    window.__LODY_ELECTRON__ = true;
    window.__LODY_PLATFORM__ =
      device === 'mac'
        ? { os: 'darwin', homeDir: '/Users/lin', machineName: 'MacBook Air' }
        : { os: 'win32', homeDir: 'C:\\Users\\lin', machineName: 'ThinkPad' };
    window.ipc = { invoke: async () => undefined, on: () => () => {}, send: () => {} };
  }
  if (device === 'iphone') {
    window.__LODY_NATIVE__ = true;
    window.__LODY_APP_INFO__ = { os_name: 'ios', model: 'iPhone17,3' };
  }
  if (isSyntheticPhone(device))
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: PHONE });
  return () => {
    delete window.__LODY_ELECTRON__;
    delete window.__LODY_PLATFORM__;
    delete window.ipc;
    delete window.__LODY_NATIVE__;
    delete window.__LODY_APP_INFO__;
    Reflect.deleteProperty(navigator, 'userAgent');
  };
}
