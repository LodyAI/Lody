import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StorageAdapter } from 'loro-repo';
import { openRendererNativeWorkspaceMeta } from '../src/providers/native-workspace-meta';

afterEach(() => vi.unstubAllGlobals());

describe('the native engine switch at the renderer boundary', () => {
  for (const bridge of [undefined, false]) {
    it(`uses legacy without IPC when the native capability is ${String(bridge)}`, async () => {
      const legacy: StorageAdapter = new Proxy({} as StorageAdapter, {
        get() {
          throw new Error('legacy replica must not be inspected for migration');
        },
      });
      vi.stubGlobal('window', {
        ipc:
          bridge === undefined
            ? undefined
            : {
                nativeWorkspaceMeta: bridge,
                invoke: () => Promise.reject(new Error('native IPC is not registered')),
              },
      });
      expect(await openRendererNativeWorkspaceMeta('lw_test', legacy, 'replica')).toBeNull();
    });
  }
});
