/**
 * Node CLI half of the Today rich-node parity journeys: the real `lody_today` /
 * `lody_today_edit` MCP actions of `apps/cli` run in this process against a local
 * document manager, with images going through the shared cloud asset transport to
 * the same backend the Rust daemon uses. Replies are compared by JSON shape.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { register } from '../../cli/node_modules/tsx/dist/esm/api/index.mjs';

register({ tsconfig: fileURLToPath(new URL('../../cli/tsconfig.json', import.meta.url)) });

const [
  { LoroDocumentManager },
  { createTodayEditActions, createTodayReadActions },
  { createTodayAssetHttpTransport },
  { loadEnv },
  { bindTestPresenceApplication },
] = await Promise.all([
  import('../../cli/src/lib/loro/doc.ts'),
  import('../../cli/src/mcp/today-tools.ts'),
  import('../../../packages/cloud-api/src/today-assets.ts'),
  import('../../cli/src/utils/const.ts'),
  import('../../cli/tests/presence-application-fixture.ts'),
]);

const silentLogger: any = {
  info: () => {},
  warn: () => {},
  error: () => {},
  success: () => {},
  debug: () => {},
  trace: () => {},
  setLevel: () => {},
  setDebug: () => {},
  child: () => silentLogger,
  close: async () => {},
};

export type NodeTodayMcp = {
  call: (tool: 'lody_today' | 'lody_today_edit', action: string, args: object) => Promise<any>;
  /** Records that `nodeId` on `date` moved to `link`, as a client's cross-day move would. */
  writeRedirect: (date: string, nodeId: string, link: string) => Promise<void>;
  close: () => Promise<void>;
};

export async function startNodeTodayMcp(options: {
  root: string;
  workspaceId: string;
  userId: string;
  contentMode: 'cloud' | 'e2ee';
  workspaceSlug: string;
  webOrigin: string;
  apiBaseUrl: string;
  plaintextToken: string;
  attachmentToken?: () => Promise<string>;
}): Promise<NodeTodayMcp> {
  const previousDataDir = process.env.LODY_DATA_DIR;
  process.env.LODY_DATA_DIR = path.join(options.root, 'node-cli-data');
  fs.mkdirSync(process.env.LODY_DATA_DIR, { recursive: true });
  loadEnv();
  const presence = bindTestPresenceApplication(silentLogger);
  const manager = await LoroDocumentManager.create(
    options.workspaceId,
    options.userId,
    silentLogger,
    { keepWorkspaceCatalogJoined: false }
  );
  const assets = createTodayAssetHttpTransport({
    apiBaseUrl: options.apiBaseUrl,
    token: async (kind: 'plaintext' | 'encrypted') => {
      if (kind === 'plaintext') return options.plaintextToken;
      if (!options.attachmentToken) throw new Error('e2ee_attachment_unavailable');
      return await options.attachmentToken();
    },
  });
  const run = (fn: (ctx: any) => Promise<any>) =>
    fn({
      manager,
      workspace: {
        id: options.workspaceId,
        slug: options.workspaceSlug,
        name: 'Parity',
        role: 'owner',
        contentMode: options.contentMode,
      },
      requesterUserId: options.userId,
      offline: true,
      origin: 'mcp:today',
      baseDir: options.root,
      webOrigin: options.webOrigin,
      assets: { transport: 'cloud', assets, encrypted: options.contentMode === 'e2ee' },
    });
  const errorResult = (error: unknown) => ({
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          ok: false,
          error: { message: error instanceof Error ? error.message : String(error) },
        }),
      },
    ],
  });
  const actions: Record<string, Record<string, any>> = {
    lody_today: createTodayReadActions(run as any, errorResult as any),
    lody_today_edit: createTodayEditActions(run as any, errorResult as any),
  };
  return {
    async call(tool, action, args) {
      const entry = actions[tool]![action];
      if (!entry) throw new Error(`Node CLI ${tool} has no action ${action}`);
      const result = await entry.run(args);
      return JSON.parse(result.content[0].text);
    },
    async writeRedirect(date, nodeId, link) {
      const docId = `today-${encodeURIComponent(options.userId)}-${date}`;
      const { doc } = await manager.repo.openPersistedDoc(docId);
      doc.getMap('redirects').set(nodeId, link);
      doc.commit();
      await manager.repo.flush();
    },
    async close() {
      await manager.cleanUp({ fast: true });
      await presence.closeLegacy();
      if (previousDataDir === undefined) delete process.env.LODY_DATA_DIR;
      else process.env.LODY_DATA_DIR = previousDataDir;
      loadEnv();
    },
  };
}

/**
 * The JSON shape of a reply: object keys (sorted) with the shapes of their values,
 * arrays as the set of their element shapes, scalars as their type.
 */
export function jsonShape(value: unknown): unknown {
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    const shapes = new Map(value.map((v) => [JSON.stringify(jsonShape(v)), jsonShape(v)]));
    return [...shapes.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, s]) => s);
  }
  if (typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as object)
        .sort()
        .map((key) => [key, jsonShape((value as Record<string, unknown>)[key])])
    );
  }
  return typeof value;
}
