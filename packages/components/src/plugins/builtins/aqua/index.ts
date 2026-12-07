import type { PluginManifest } from '@lody/shared/plugins/manifest-schema';
import css from './aqua.css?raw';

const stylesheet = 'aqua.css';
export const aquaManifest: PluginManifest = {
  id: 'aqua',
  version: '0.1.0',
  title: 'Aqua',
  themes: [
    {
      id: 'classic',
      label: 'Aqua Classic',
      appearance: 'light',
      styles: [stylesheet],
      seed: {
        bg: '#eef0f3',
        fg: '#33383f',
        surface: '#f7f8fa',
        accent: '#2f7de0',
        border: '#aeb3bc',
        muted: '#60656e',
        danger: '#c43126',
      },
      tokens: {
        fontSans: "'Lucida Grande', 'Lucida Sans Unicode', 'Helvetica Neue', Verdana, sans-serif",
      },
    },
  ],
};
export function aquaAssets(path: string) {
  if (path !== stylesheet) throw Error('Unknown Aqua asset');
  return new TextEncoder().encode(css);
}
