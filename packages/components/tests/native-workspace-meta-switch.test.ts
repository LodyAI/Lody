import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { StorageAdapter } from 'loro-repo';

/** Every native IPC call this renderer makes, by method name. */
const calls: string[] = [];
const ipc: { native: Record<string, (input: unknown) => Promise<unknown>> | undefined } = {
  native: undefined,
};
vi.mock('@/lib/electron-ipc-client', () => ({
  getIpcServices: () => (ipc.native ? { nativeWorkspaceMeta: ipc.native } : null),
  onIpcEvent: () => () => {},
}));

const { openRendererNativeWorkspaceMeta } = await import('../src/providers/native-workspace-meta');

/** Main with the native engine switched off: it answers `available` and nothing else. */
const switchedOff = new Proxy(
  {},
  {
    get: (_target, method: string) => async () => {
      calls.push(method);
      if (method === 'available') return false;
      throw new Error('native_meta_disabled');
    },
  }
) as Record<string, (input: unknown) => Promise<unknown>>;

const legacy = {
  inventory: async () => {
    calls.push('legacy-inventory');
    return { docIds: ['session-1'], flockDocIds: [] };
  },
  loadMeta: async () => {
    calls.push('legacy-meta');
    return undefined;
  },
} as unknown as StorageAdapter;

describe('the native engine switched off', () => {
  beforeEach(() => {
    calls.length = 0;
  });

  it('keeps every renderer, encrypted or not, on its legacy repo: one availability check, nothing else', async () => {
    ipc.native = switchedOff;
    for (const encrypted of [false, true]) {
      expect(
        await openRendererNativeWorkspaceMeta('ws_1', legacy, 'replica', encrypted)
      ).toBeNull();
    }
    expect(calls).toEqual(['available', 'available']);
  });

  it('keeps a renderer without the desktop bridge on its legacy repo', async () => {
    ipc.native = undefined;
    expect(await openRendererNativeWorkspaceMeta('ws_1', legacy, 'replica')).toBeNull();
    expect(calls).toEqual([]);
  });
});
