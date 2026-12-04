// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

const begins: Array<Record<string, unknown>> = [];
let duringBegin: (() => void) | undefined;
const api = {
  beginLegacyBacklog: vi.fn(async (input: Record<string, unknown>) => {
    begins.push(input);
    duringBegin?.();
    return [];
  }),
  settleLegacyBacklog: vi.fn(async () => {}),
  endLegacyBacklog: vi.fn(async () => {}),
  waitForContentRemote: vi.fn(async () => true),
};
vi.mock('@/lib/electron-ipc-client', () => ({
  getIpcServices: () => ({ nativeWorkspaceMeta: api }),
  onIpcEvent: () => () => {},
}));

const { markLegacyReplicaUse, replayRendererLegacyBacklog } =
  await import('../src/providers/native-workspace-meta');

/** A replica with nothing beyond what its remote confirmed. */
const emptyReplica = {
  loadMeta: async () => undefined,
  loadDoc: async () => undefined,
  inventory: async () => ({ docIds: [], flockDocIds: [] }),
} as never;

const replay = () =>
  replayRendererLegacyBacklog({
    workspaceId: 'ws',
    replicaName: 'lody-loro-repo-db-ws',
    bucketId: () => 'bucket',
    gatewayOrigins: [],
    storage: emptyReplica,
    docCursors: { load: async () => null, save: async () => {} },
    meta: {} as never,
    signal: new AbortController().signal,
  });

describe('the desktop replay of a replica used on the legacy path', () => {
  afterEach(() => {
    begins.length = 0;
    duringBegin = undefined;
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('restarts from scratch once after a legacy use, then trusts its progress again', async () => {
    markLegacyReplicaUse('lody-loro-repo-db-ws');
    await replay();
    expect(begins).toEqual([{ workspaceId: 'ws', source: expect.any(String), restart: true }]);

    await replay();
    expect(begins[1]).toEqual({ workspaceId: 'ws', source: expect.any(String) });
  });

  it('keeps the mark when another window uses the replica on the legacy path meanwhile', async () => {
    let now = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => (now += 1));
    markLegacyReplicaUse('lody-loro-repo-db-ws');
    duringBegin = () => markLegacyReplicaUse('lody-loro-repo-db-ws');
    await replay();

    duringBegin = undefined;
    await replay();
    expect(begins.map((each) => each.restart)).toEqual([true, true]);
  });
});
