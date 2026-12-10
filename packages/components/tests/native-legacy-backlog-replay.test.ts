// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NativeMetaLegacyCheckSchema } from '@lody/shared/native-workspace-meta-ipc';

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

const { formatRendererSource, markLegacyReplicaUse, replayRendererLegacyBacklog } =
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

  it('formatRendererSource hashes >200-char encrypted repoDbName into distinct valid sources for primary vs auxiliary windows', async () => {
    const rendererSourceRe = /^renderer:[\w.-]{1,128}$/;
    expect(formatRendererSource('lody-loro-repo-db-ws')).toBe('renderer:lody-loro-repo-db-ws');
    const exact128 = 'a'.repeat(128);
    expect(formatRendererSource(exact128)).toBe(`renderer:${exact128}`);
    const over128 = 'a'.repeat(129);
    const formattedOver128 = formatRendererSource(over128);
    expect(formattedOver128).toMatch(rendererSourceRe);
    expect(formattedOver128).toHaveLength('renderer:'.length + 125);

    const workspaceId = 'ws_0196f8e2-7c90-7a11-b3d4-e5f6a7b8c9d0';
    const genesisHash = '1a2b3c4d'.repeat(8);
    const signingPublicKey = '9f8e7d6c'.repeat(8);
    const sharedPrefix = `lody-loro-repo-db-${workspaceId}-e2ee-${genesisHash}-${signingPublicKey}`;
    const primaryDbName = `${sharedPrefix}-window-primary-0001`;
    const auxiliaryDbName = `${sharedPrefix}-window-auxiliary-0002`;
    expect(primaryDbName.length).toBeGreaterThan(200);
    expect(auxiliaryDbName.length).toBeGreaterThan(200);

    const primarySource = formatRendererSource(primaryDbName);
    const auxiliarySource = formatRendererSource(auxiliaryDbName);
    expect(primarySource).toMatch(rendererSourceRe);
    expect(auxiliarySource).toMatch(rendererSourceRe);
    expect(primarySource).toHaveLength('renderer:'.length + 125);
    expect(auxiliarySource).toHaveLength('renderer:'.length + 125);
    expect(primarySource).not.toBe(auxiliarySource);
    expect(formatRendererSource(primaryDbName)).toBe(primarySource);
    expect(NativeMetaLegacyCheckSchema.parse({ workspaceId: 'ws', source: primarySource })).toEqual(
      { workspaceId: 'ws', source: primarySource }
    );
    expect(
      NativeMetaLegacyCheckSchema.parse({ workspaceId: 'ws', source: auxiliarySource })
    ).toEqual({ workspaceId: 'ws', source: auxiliarySource });

    await replayRendererLegacyBacklog({
      workspaceId: 'ws',
      replicaName: primaryDbName,
      bucketId: () => 'bucket',
      gatewayOrigins: [],
      storage: emptyReplica,
      docCursors: { load: async () => null, save: async () => {} },
      meta: {} as never,
      signal: new AbortController().signal,
    });
    await replayRendererLegacyBacklog({
      workspaceId: 'ws',
      replicaName: auxiliaryDbName,
      bucketId: () => 'bucket',
      gatewayOrigins: [],
      storage: emptyReplica,
      docCursors: { load: async () => null, save: async () => {} },
      meta: {} as never,
      signal: new AbortController().signal,
    });
    expect(begins.map((each) => each.source)).toEqual([primarySource, auxiliarySource]);
  });
});
