import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';

// Only the pinned tool tree supplies third-party code. Import the same shared
// implementations the product barrel exports, without loading a CLI workspace.
export async function sourceTools(root, tools) {
  const require = createRequire(path.join(tools, 'package.json'));
  const manifest = new URL(
    '../../skills/verify-session-execution/toolchain.package.json',
    import.meta.url
  );
  const { dependencies } = JSON.parse(await fs.readFile(manifest, 'utf8'));
  for (const [name, version] of Object.entries(dependencies)) {
    const installed = path.join(tools, 'node_modules', name, 'package.json');
    assert.equal(
      JSON.parse(await fs.readFile(installed, 'utf8')).version,
      version,
      'Locked verifier dependency: ' + name
    );
  }
  const { build } = require('esbuild');
  const boundary = {
    name: 'session-source-boundary',
    setup(builder) {
      builder.onResolve({ filter: /^(effect|zod|better-sqlite3)$/ }, ({ path: id }) => ({
        path: require.resolve(id),
        external: true,
      }));
      builder.onResolve({ filter: /^@lody\/shared$/ }, () => ({
        path: 'shared',
        namespace: 'replay',
      }));
      builder.onLoad({ filter: /^shared$/, namespace: 'replay' }, () => ({
        resolveDir: path.join(root, 'packages/shared/src'),
        contents: [
          "export { LODY_MAX_CHAIN_DEPTH, LodyOperationCompletionSchema, LodyOperationIdSchema } from './session-orchestration.ts';",
          "export { estimateTextTokens } from './token-estimate.ts';",
        ].join('\n'),
      }));
      builder.onResolve({ filter: /^@\/utils\/logger$/ }, () => ({
        path: 'logger',
        namespace: 'replay',
      }));
      builder.onLoad({ filter: /^logger$/, namespace: 'replay' }, () => ({
        contents: 'export const getLogger = () => ({ warn() {} });',
      }));
    },
  };
  return {
    require,
    build: ({ plugins = [], ...options }) =>
      build({
        bundle: true,
        format: 'esm',
        platform: 'node',
        logLevel: 'silent',
        ...options,
        plugins: [boundary, ...plugins],
      }),
  };
}
