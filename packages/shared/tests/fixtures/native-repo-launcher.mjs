/**
 * A process that launches the native repo host through `connectNativeRepo`,
 * the way the daemon or desktop main does, then exits. Its parent holds a pipe
 * to it: the host must keep none of this process's descriptors.
 * Arguments: the engine data directory.
 */
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'esbuild';

/** Source modules import each other without the `.ts` extension and use full TypeScript. */
registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (error) {
      if (!specifier.startsWith('.')) throw error;
      return next(`${specifier}.ts`, context);
    }
  },
  load(url, context, next) {
    if (!url.startsWith('file:') || !url.endsWith('.ts')) return next(url, context);
    const { code } = transformSync(readFileSync(fileURLToPath(url), 'utf8'), {
      loader: 'ts',
      format: 'esm',
    });
    return { format: 'module', source: code, shortCircuit: true };
  },
});

const { connectNativeRepo } = await import('../../src/node/native-repo.ts');
const hostScript = fileURLToPath(new URL('./native-repo-host.mjs', import.meta.url));
const connection = await connectNativeRepo({
  launcher: () => ({ command: process.execPath, args: [hostScript] }),
  dataDir: process.argv[2],
});
await connection.close();
process.stdout.write('connected\n', () => process.exit(0));
