// Executed in independent Node processes. Every replica must be open and empty
// before any of them can contact the scripted server.
import { readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { LoroDoc } from 'loro-crdt';
import { LoroRepo } from 'loro-repo';
import type { WorkspaceId } from '@lody/shared';
import type { LoroStreamsTokenProviderLegacy } from '@lody/platform';
import type { Logger } from '../../src/utils/logger';
import {
  createCliSqliteRepoStore,
  createDocumentRemoteCursorStore,
} from '../../src/lib/loro/sqlite-repo-store';
import { createCliStreamsTransport } from '../../src/lib/loro/streams-transport';

const [root, mode, ws, docId, now] = process.argv.slice(2);
if (
  !root ||
  !mode ||
  !ws ||
  !docId ||
  process.env.LODY_DATA_DIR !== root ||
  !path.basename(root).startsWith('lody-replica-checkpoints-') ||
  ws !== 'ws-replica-checkpoints'
)
  throw new Error('Expected disposable command data directory');
const workspaceId = ws as WorkspaceId;
const store = await createCliSqliteRepoStore(workspaceId);
const repo = await LoroRepo.create({
  storageAdapter: store.storageAdapter,
  metaDebounceCommitMs: 0,
});
const documentRemoteCursorStore = createDocumentRemoteCursorStore(store, 'process');
const remote = new LoroDoc();
remote.setPeerId('42');
remote.getText('t').insert(0, 'covered');
const snapshot = remote.export({ mode: 'snapshot' });
const offset = '00000000000000000100';
let bootstraps = 0;
let resumed = false;
globalThis.fetch = async (input) => {
  const url = new URL(input instanceof Request ? input.url : input);
  const headers = { 'Stream-Next-Offset': offset, 'Stream-Up-To-Date': 'true' };
  if (url.pathname.endsWith('/bootstrap')) {
    if (mode === 'crash') process.exit(27);
    bootstraps++;
    return new Response(
      Buffer.concat([
        Buffer.from('--cp\r\nContent-Type: application/octet-stream\r\n\r\n'),
        snapshot,
        Buffer.from('\r\n--cp--\r\n'),
      ]),
      {
        headers: {
          ...headers,
          'Content-Type': 'multipart/mixed; boundary=cp',
          'Stream-Snapshot-Offset': offset,
        },
      }
    );
  }
  if (url.searchParams.get('offset') === offset) resumed = true;
  return new Response(null, {
    headers: { ...headers, 'Content-Type': 'application/octet-stream' },
  });
};
try {
  const { adapter } = await createCliStreamsTransport({
    workspaceId,
    userId: 'synthetic-user',
    repo,
    documentRemoteCursorStore,
    webSocketEnabled: false,
    content: { mode: 'plaintext' },
    logger: new Proxy({}, { get: () => () => {} }) as Logger,
    tokenProvider: {
      getToken: async () => 'synthetic',
      createAuthCallback: () => async () => 'synthetic',
      getGatewayBaseUrl: () => 'https://streams.checkpoint.invalid',
      getShardHostSuffix: () => undefined,
    } as unknown as LoroStreamsTokenProviderLegacy,
  });
  await repo.addTransport('streams', adapter, { ephemeral: false });
  const { doc } = await repo.openPersistedDoc(docId);
  if (mode === 'pending') {
    Date.now = () => Number(now);
    const result = await adapter.syncDoc(docId, doc);
    console.log(
      JSON.stringify({
        bootstraps,
        code: result.error?.streamsCode,
        pending: Boolean(doc.exportPendingUpdates()?.byteLength),
      })
    );
  } else {
    if (doc.version().toJSON().size) throw new Error('Expected empty replica');
    if (mode !== 'crash') {
      const gate = path.join(root, 'ready');
      await writeFile(path.join(gate, String(process.pid)), '');
      while ((await readdir(gate)).length < Number(mode)) {
        // The parent bounds the process. Only the final ready marker opens the gate.
      }
    }
    await repo.sync({ scope: 'doc', docIds: [docId] });
    console.log(
      JSON.stringify({ pid: process.pid, bootstraps, resumed, text: doc.getText('t').toString() })
    );
  }
} finally {
  await repo.destroy();
  store.sqliteStore.close();
  remote.free();
}
