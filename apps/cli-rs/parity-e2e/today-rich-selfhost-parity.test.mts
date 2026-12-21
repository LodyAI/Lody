/**
 * Today rich-node agent surface parity against the self-host backend
 * (`mobile-selfhost-server.mts`): the Rust daemon MCP and the Node CLI MCP run the
 * same journey on a cloud workspace and must reply with the same JSON shapes
 * (`.agents/docs/today-rich-nodes.md` §6): `uploadImage` / `getImage` / `editImage` through the
 * today-assets routes, table `cell` edits, `moved` / `movedRefs` after a cross-day
 * move, and `webUrl` on nodes.
 *
 * Run: node --no-use-env-proxy --import ./apps/electron/scripts/node-test-ts-resolve.mjs \
 *   --test apps/cli-rs/parity-e2e/today-rich-selfhost-parity.test.mts
 * after `pnpm install` and building the self-host binaries (see mobile-selfhost-server.mts).
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Flock, LoroDoc, REPO_ROOT, createTinyPngBuffer, waitUntil } from './harness.mts';
import { startMobileSelfhostServer } from './mobile-selfhost-server.mts';
import { jsonShape, startNodeTodayMcp } from './today-rich-parity-lib.mts';

for (const key of [
  'http_proxy',
  'https_proxy',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'no_proxy',
]) {
  delete process.env[key];
}

const streamsLoro = await import(
  path.join(REPO_ROOT, 'apps/cli/node_modules/@loro-dev/streams-crdt/dist/loro.js')
);
const streamsFlock = await import(
  path.join(REPO_ROOT, 'apps/cli/node_modules/@loro-dev/streams-crdt/dist/flock.js')
);

type Reply = Record<string, any>;
type Call = (
  tool: 'lody_today' | 'lody_today_edit',
  action: string,
  args: object
) => Promise<Reply>;

/** One journey on one agent surface; returns every reply by step name. */
async function journey(
  call: Call,
  date: string,
  imagePath: string,
  writeRedirect: (nodeId: string, link: string) => Promise<void>,
  waitForRedirect: (probe: () => Promise<boolean>) => Promise<void>
): Promise<Record<string, Reply>> {
  const replies: Record<string, Reply> = {};
  const step = async (name: string, tool: Parameters<Call>[0], action: string, args: object) => {
    replies[name] = await call(tool, action, args);
    assert.equal(replies[name]!.ok, true, `${name}: ${JSON.stringify(replies[name])}`);
    return replies[name]!;
  };
  await step('addCode', 'lody_today_edit', 'add', {
    date,
    text: 'const a = 1;',
    kind: 'code',
    lang: 'ts',
  });
  const table = await step('addTable', 'lody_today_edit', 'add', {
    date,
    text: '| a | b |\n| --- | --- |\n| 1 | 2 |',
    markdown: true,
  });
  await step('cell', 'lody_today_edit', 'cell', {
    target: table.createdLinks[0],
    row: 1,
    col: 1,
    text: 'two',
  });
  const pic = await step('addText', 'lody_today_edit', 'add', { date, text: 'diagram' });
  const picLink = pic.createdLinks[0] as string;
  await step('uploadImage', 'lody_today_edit', 'uploadImage', {
    target: picLink,
    path: imagePath,
    alt: 'diagram',
  });
  await step('getImage', 'lody_today', 'getImage', { target: picLink });
  await step('editImage', 'lody_today_edit', 'editImage', {
    target: picLink,
    alt: 'diagram v2',
    displayWidth: 320,
  });
  await step('read', 'lody_today', 'read', { date });

  // A client moved node 77@9 of this page to the image node's place on the same day.
  await writeRedirect('77@9', picLink);
  await waitForRedirect(async () => {
    const reply = await call('lody_today_edit', 'edit', { ref: '77@9', date, text: 'moved' });
    if (reply.ok !== true) return false;
    replies.editMoved = reply;
    return true;
  });
  await step('todoMoved', 'lody_today_edit', 'todo', { refs: ['77@9'], date, mode: 'open' });
  return replies;
}

test('Today rich nodes: Rust daemon MCP and Node CLI MCP reply alike on the self-host backend', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-today-parity-'));
  const server = await startMobileSelfhostServer({
    port: 0,
    certDir: path.join(REPO_ROOT, 'apps/cli-rs/target/selfhost-today-certs'),
    buildIfMissing: true,
    seedE2ee: false,
  });
  t.after(async () => {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const { workspaceId, machineId, testAccount, daemonControl } = server.readyInfo;
  assert.ok(daemonControl, 'the self-host backend runs a daemon');
  const userId = testAccount.userId;
  const imagePath = path.join(root, 'diagram.png');
  fs.writeFileSync(imagePath, createTinyPngBuffer());

  // The daemon scopes agent MCP calls to a session it owns: publish one in Meta.
  const agentSession = randomUUID();
  const remote = (stream: string) =>
    `${server.riverrunOrigin}/ds/lody/${encodeURIComponent(stream)}`;
  const metaFlock = new Flock('today-parity-meta');
  const metaCrdt = new streamsFlock.StreamsCrdt({
    streamUrl: remote(`${workspaceId}:meta`),
    adapter: streamsFlock.createFlockAdapter(metaFlock),
    auth: async () => 'parity-cloud-streams-token',
  });
  t.after(() => metaCrdt.close?.());
  await metaCrdt.join();
  const room = `session-${agentSession}`;
  metaFlock.set(['e', room], true);
  for (const [key, value] of Object.entries({
    id: agentSession,
    machineId,
    userId,
    title: 'Today parity agent',
    isArchived: false,
    createdAt: new Date().toISOString(),
  })) {
    metaFlock.set(['m', room, key], value as any);
  }
  await metaCrdt.sync();

  const rust: Call = (tool, action, args) =>
    new Promise((resolve, reject) => {
      const body = JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: tool, arguments: { action, arguments: args } },
      });
      const req = http.request(
        {
          socketPath: daemonControl.controlSocketPath,
          path: '/mcp-control',
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body),
            'x-lody-local-token': daemonControl.token,
            'x-lody-local-control': '1',
            'x-lody-mcp-session-id': agentSession,
            'x-lody-mcp-workspace-id': workspaceId,
            'x-lody-mcp-machine-id': machineId,
            'x-lody-mcp-workdir-b64': Buffer.from(daemonControl.workdir).toString('base64url'),
          },
        },
        (res) => {
          let text = '';
          res.setEncoding('utf8').on('data', (c) => (text += c));
          res.on('end', () => {
            try {
              resolve(JSON.parse(JSON.parse(text).result.content[0].text));
            } catch (error) {
              reject(new Error(`${res.statusCode} ${text}: ${error}`));
            }
          });
        }
      );
      req.on('error', reject);
      req.end(body);
    });
  await waitUntil(
    async () => (await rust('lody_today', 'list', {})).ok === true,
    'daemon accepts the agent session',
    20_000
  );

  const node = await startNodeTodayMcp({
    root,
    workspaceId,
    userId,
    contentMode: 'cloud',
    workspaceSlug: server.readyInfo.workspaceSlug,
    // The daemon builds node web URLs from its default site origin.
    webOrigin: 'https://lody.ai',
    apiBaseUrl: server.internalHttpOrigin,
    plaintextToken: server.cliToken,
  });
  t.after(() => node.close());

  const rustDate = '2026-12-21';
  const rustReplies = await journey(
    rust,
    rustDate,
    imagePath,
    async (nodeId, link) => {
      const doc = new LoroDoc();
      const crdt = new streamsLoro.StreamsCrdt({
        streamUrl: remote(`${workspaceId}:td:${encodeURIComponent(userId)}:${rustDate}`),
        adapter: streamsLoro.createLoroDocAdapter(doc),
        auth: async () => 'parity-cloud-streams-token',
      });
      try {
        await crdt.join();
        doc.getMap('redirects').set(nodeId, link);
        doc.commit();
        await crdt.sync();
      } finally {
        await crdt.close?.();
      }
    },
    (probe) => waitUntil(probe, 'daemon sees the redirect', 20_000).then(() => {})
  );
  const nodeDate = '2026-12-22';
  const nodeReplies = await journey(
    node.call,
    nodeDate,
    imagePath,
    (nodeId, link) => node.writeRedirect(nodeDate, nodeId, link),
    async (probe) => assert.ok(await probe(), 'Node CLI follows the redirect')
  );

  for (const name of Object.keys(rustReplies)) {
    assert.deepEqual(
      jsonShape(rustReplies[name]),
      jsonShape(nodeReplies[name]),
      `${name} reply shapes differ:\nrust ${JSON.stringify(rustReplies[name])}\nnode ${JSON.stringify(nodeReplies[name])}`
    );
  }

  // Both uploads landed in the today-assets routes and read back the original.
  for (const replies of [rustReplies, nodeReplies]) {
    const assetId = String(replies.uploadImage!.node.image.assetId);
    const stored = await fetch(
      `${server.internalHttpOrigin}/api/workspaces/${encodeURIComponent(workspaceId)}/today-assets/${assetId}`,
      { headers: { authorization: `Bearer ${server.cliToken}` } }
    );
    assert.equal(stored.status, 200, `${assetId} is stored on the self-host backend`);
    assert.deepEqual(Buffer.from(await stored.arrayBuffer()), createTinyPngBuffer());
    assert.deepEqual(fs.readFileSync(replies.getImage!.path), createTinyPngBuffer());
    // editImage changes the image in place: same asset, new alt and width.
    assert.equal(replies.editImage!.node.image.assetId, assetId);
    assert.equal(replies.editImage!.node.image.alt, 'diagram v2');
    assert.equal(replies.editImage!.node.image.displayWidth, 320);
    const read = replies.read!.nodes as Reply[];
    assert.deepEqual(read.find((n) => n.kind === 'table')?.table, {
      header: ['a', 'b'],
      align: [null, null],
      rows: [['1', 'two']],
    });
    assert.equal(read.find((n) => n.kind === 'code')?.lang, 'ts');
    assert.equal(replies.editMoved!.moved, true);
    assert.equal(replies.editMoved!.node.link, replies.addText!.createdLinks[0]);
    assert.deepEqual(replies.todoMoved!.movedRefs, [
      { ref: '77@9', link: replies.addText!.createdLinks[0] },
    ]);
  }
  // Node web URLs follow one template on both surfaces.
  const template = (replies: Record<string, Reply>, date: string) =>
    (replies.read!.nodes as Reply[]).map((n) =>
      String(n.webUrl).replace(encodeURIComponent(n.id), '<id>').replace(date, '<date>')
    );
  assert.deepEqual(template(rustReplies, rustDate), template(nodeReplies, nodeDate));
});
