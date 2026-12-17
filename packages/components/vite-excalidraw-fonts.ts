import { readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { bundledAssetsPlugin } from './vite-bundled-assets';

export function excalidrawFontsPlugin() {
  const entry = createRequire(import.meta.url).resolve('@excalidraw/excalidraw');
  const fonts = path.join(path.dirname(entry), 'fonts');
  const assets = readdirSync(fonts, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.woff2'))
    .map((file) => ({
      fileName: `excalidraw/fonts/${file.split(path.sep).join('/')}`,
      read: () => readFile(path.join(fonts, file)),
    }));
  return bundledAssetsPlugin('lody-excalidraw-fonts', assets, 'font/woff2');
}
