import { readFileSync } from 'node:fs';
import path from 'node:path';

/** MiniMax Code reads its sibling manifest with fs; inline it before relocating the adapter. */
export function minimaxRuntimeContractPlugin() {
  return {
    name: 'lody-minimax-runtime-contract',
    transform(code, id) {
      if (!id.replaceAll('\\', '/').endsWith('/acp-extension-minimax-code/dist/manifest.js')) {
        return null;
      }
      const urlLine = 'const manifestUrl = new URL("../runtime-manifest.json", import.meta.url);';
      const readExpression = 'readFileSync(manifestUrl, "utf8")';
      if (!code.includes(urlLine) || !code.includes(readExpression)) {
        throw new Error(
          'MiniMax Code manifest loader changed; update the bundled runtime contract transform.'
        );
      }
      const manifest = readFileSync(
        path.resolve(path.dirname(id), '../runtime-manifest.json'),
        'utf8'
      );
      JSON.parse(manifest);
      const next = code
        .replace(urlLine, '')
        .replace(readExpression, JSON.stringify(manifest));
      return { code: next, map: null };
    },
  };
}
