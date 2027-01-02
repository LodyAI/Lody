import { build } from 'esbuild';
import { devinRuntimeContractPlugin } from './devin-runtime-contract.mjs';
import { inlinePackageManifestPlugin } from './inline-package-manifest.mjs';
import { minimaxRuntimeContractPlugin } from './minimax-runtime-contract.mjs';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { constants, zstdCompressSync } from 'node:zlib';

const DEFAULT_ROOT = fileURLToPath(new URL('../', import.meta.url));
export const DEEPSEEK_PRESET_IDS = ['standard', 'ptc', 'minimal', 'cordis'];
export const RUST_ASSET_ENTRIES = {
  'lody-preview-worker.mjs': 'src/preview/rust-worker.ts',
  'lody-plugin-worker.mjs': 'src/plugins/rust-worker.ts',
  'cloudflared-worker.js': 'src/preview/cloudflared-worker.ts',
  'sorbet-control.js': 'src/sorbet-control-entry.ts',
  ...Object.fromEntries(
    ['codex', 'claude', 'grok', 'deepseek', 'devin', 'minimax', 'omp'].map((name) => [
      `${name}-acp.js`,
      `src/${name}-acp-entry.ts`,
    ])
  ),
};

export async function buildRustAssets({
  root = DEFAULT_ROOT,
  outdir = resolve(root, '../cli-rs/target/node-assets'),
} = {}) {
  const resolvedOutdir = resolve(outdir);
  const parentDir = dirname(resolvedOutdir);
  await mkdir(parentDir, { recursive: true });
  const stagingDir = await mkdtemp(resolve(parentDir, '.node-assets-staging-'));

  try {
    const miniMax = JSON.parse(
      await readFile(
        resolve(root, '../../packages/acp-extension-minimax-code/runtime-manifest.json'),
        'utf8'
      )
    );
    if (
      typeof miniMax?.upstreamPackage !== 'string' ||
      !miniMax.upstreamPackage.trim() ||
      typeof miniMax?.verifiedUpstreamVersion !== 'string' ||
      !miniMax.verifiedUpstreamVersion.trim()
    ) {
      throw new Error('Invalid MiniMax runtime-manifest.json package identity');
    }
    await writeFile(
      resolve(stagingDir, 'minimax-package.txt'),
      `${miniMax.upstreamPackage.trim()}@${miniMax.verifiedUpstreamVersion.trim()}`
    );

    for (const [name, entry] of Object.entries(RUST_ASSET_ENTRIES)) {
      const { outputFiles } = await build({
        absWorkingDir: root,
        entryPoints: [entry],
        platform: 'node',
        bundle: true,
        format: 'esm',
        // Only the TS daemon writes Providers through this module; it would pull in its ACP runner.
        external: ['@/agent/sorbet-provider-connection'],
        plugins: [
          {
            name: 'adapter-manifests',
            setup(bundle) {
              bundle.onLoad({ filter: /[\\/]manifest\.js$/ }, async ({ path }) => {
                const code = await readFile(path, 'utf8');
                for (const plugin of [
                  devinRuntimeContractPlugin(),
                  minimaxRuntimeContractPlugin(),
                ]) {
                  const transformed = plugin.transform(code, path);
                  if (transformed) return { contents: transformed.code, loader: 'js' };
                }
              });
              // The embedded bundle has no dependency manifests beside it.
              const { transform } = inlinePackageManifestPlugin();
              bundle.onLoad({ filter: /@sorbetai[\\/]control[\\/].*\.js$/ }, async ({ path }) => {
                const code = await readFile(path, 'utf8');
                return { contents: transform(code, path)?.code ?? code, loader: 'js' };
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
      if (!outputFiles?.[0]?.contents?.length) {
        throw new Error(`Empty bundle emitted for ${name}`);
      }
      await writeFile(
        resolve(stagingDir, `${name}.zst`),
        zstdCompressSync(outputFiles[0].contents, {
          params: { [constants.ZSTD_c_compressionLevel]: 10 },
        })
      );
    }

    const presets = resolve(stagingDir, 'deepseek-agent-presets');
    await mkdir(presets, { recursive: true });
    for (const id of DEEPSEEK_PRESET_IDS) {
      const file = resolve(root, '../../packages/acp-extension-dsh/presets', `${id}.yml`);
      const raw = await readFile(file);
      if (raw.length === 0) {
        throw new Error(`Empty DeepSeek preset ${id}.yml`);
      }
      await writeFile(resolve(presets, `${id}.yml.zst`), zstdCompressSync(raw));
    }

    await rm(resolvedOutdir, { recursive: true, force: true });
    await rename(stagingDir, resolvedOutdir);
    return resolvedOutdir;
  } catch (error) {
    await rm(stagingDir, { recursive: true, force: true });
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await buildRustAssets({ outdir: process.argv[2] });
}
