import { build } from 'esbuild';
import { devinRuntimeContractPlugin } from './devin-runtime-contract.mjs';
import { minimaxRuntimeContractPlugin } from './minimax-runtime-contract.mjs';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { constants, zstdCompressSync } from 'node:zlib';

const root = fileURLToPath(new URL('../', import.meta.url));
const outdir = resolve(process.argv[2] ?? resolve(root, '../cli-rs/target/node-assets'));
await mkdir(outdir, { recursive: true });
const miniMax = JSON.parse(
  await readFile(
    resolve(root, '../../packages/acp-extension-minimax-code/runtime-manifest.json'),
    'utf8'
  )
);
await writeFile(
  resolve(outdir, 'minimax-package.txt'),
  miniMax.upstreamPackage + '@' + miniMax.verifiedUpstreamVersion
);
const entries = {
  'lody-preview-worker.mjs': 'src/preview/rust-worker.ts',
  'cloudflared-worker.js': 'src/preview/cloudflared-worker.ts',

  ...Object.fromEntries(
    ['codex', 'claude', 'grok', 'deepseek', 'devin', 'minimax'].map((name) => [
      name + '-acp.js',
      'src/' + name + '-acp-entry.ts',
    ])
  ),
};
for (const [name, entry] of Object.entries(entries)) {
  const { outputFiles } = await build({
    absWorkingDir: root,
    entryPoints: [entry],
    platform: 'node',
    bundle: true,
    format: 'esm',
    plugins: [
      {
        name: 'adapter-manifests',
        setup(bundle) {
          bundle.onLoad({ filter: /[\\/]manifest\.js$/ }, async ({ path }) => {
            const code = await readFile(path, 'utf8');
            for (const plugin of [devinRuntimeContractPlugin(), minimaxRuntimeContractPlugin()]) {
              const transformed = plugin.transform(code, path);
              if (transformed) return { contents: transformed.code, loader: 'js' };
            }
          });
        },
      },
    ],
    write: false,
    minifyWhitespace: true,
    keepNames: true,
    legalComments: 'inline',
    banner: {
      js: "import {createRequire as __lodyEmbeddedRequire} from 'node:module';const require = __lodyEmbeddedRequire(import.meta.url);",
    },
  });
  await writeFile(
    resolve(outdir, name + '.zst'),
    zstdCompressSync(outputFiles[0].contents, {
      params: { [constants.ZSTD_c_compressionLevel]: 10 },
    })
  );
}

const presets = resolve(outdir, 'deepseek-agent-presets');
await mkdir(presets, { recursive: true });
for (const id of ['standard', 'ptc', 'minimal', 'cordis']) {
  const file = resolve(root, '../../packages/acp-extension-dsh/presets', id + '.yml');
  await writeFile(resolve(presets, id + '.yml.zst'), zstdCompressSync(await readFile(file)));
}
