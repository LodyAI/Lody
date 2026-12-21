import type { Plugin } from 'vite';

const STYLEX_LAYER_RE = /@layer\s+stylex\.priority\d+\b/;
const INITIAL_CSS_NAME_RE = /(^|\/)(?:index|main)(?:-[^/]+)?\.css$/;

export type BundleAssetLike = {
  type: string;
  source?: string | Uint8Array;
};

export type AssertStylexOptions = {
  requireHtmlLink?: boolean;
};

function readAssetText(asset: BundleAssetLike): string {
  if (typeof asset.source === 'string') return asset.source;
  if (asset.source instanceof Uint8Array) return new TextDecoder().decode(asset.source);
  return '';
}

function normalizeAssetHref(href: string): string {
  const withoutHashOrQuery = href.split(/[?#]/, 1)[0] ?? '';
  return withoutHashOrQuery.replace(/^(?:\.\/|\/)+/, '');
}

export function extractHtmlStylesheetHrefs(html: string): string[] {
  const hrefs: string[] = [];
  for (const match of html.matchAll(/<link\b[^>]*>/gi)) {
    const tag = match[0];
    if (!/\brel\s*=\s*["']?stylesheet\b/i.test(tag)) continue;
    const hrefMatch = /\bhref\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i.exec(tag);
    const rawHref = hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3];
    if (rawHref) hrefs.push(normalizeAssetHref(rawHref));
  }
  return hrefs;
}

export function assertInitialStylexStylesheet(
  bundle: Record<string, BundleAssetLike>,
  options: AssertStylexOptions = {}
): void {
  const cssAssets = new Map<string, string>();
  for (const [fileName, item] of Object.entries(bundle)) {
    if (item?.type === 'asset' && fileName.endsWith('.css')) {
      cssAssets.set(fileName, readAssetText(item));
    }
  }

  const stylexCssFiles = [...cssAssets.entries()]
    .filter(([, content]) => STYLEX_LAYER_RE.test(content))
    .map(([fileName]) => fileName);

  const indexHtmlAsset = bundle['index.html'];
  if (indexHtmlAsset?.type === 'asset') {
    const html = readAssetText(indexHtmlAsset);
    const linkedStylesheets = extractHtmlStylesheetHrefs(html).filter((href) =>
      cssAssets.has(href)
    );
    if (options.requireHtmlLink && linkedStylesheets.length === 0) {
      throw new Error(
        `Mobile build did not link any emitted CSS stylesheet from index.html (emitted CSS: ${[...cssAssets.keys()].join(', ') || 'none'})`
      );
    }
    if (linkedStylesheets.length > 0) {
      const linkedSet = new Set(linkedStylesheets);
      const linkedWithStylex = linkedStylesheets.filter((fileName) =>
        STYLEX_LAYER_RE.test(cssAssets.get(fileName) ?? '')
      );
      if (linkedWithStylex.length === 0) {
        throw new Error(
          `StyleX CSS did not land in an initial stylesheet linked by index.html (${linkedStylesheets.join(', ')}). Found StyleX in: ${stylexCssFiles.join(', ') || 'none'}`
        );
      }
      const lazyWithStylex = stylexCssFiles.filter((fileName) => !linkedSet.has(fileName));
      if (lazyWithStylex.length > 0) {
        throw new Error(
          `StyleX CSS was injected into a non-initial stylesheet: ${lazyWithStylex.join(', ')}`
        );
      }
      return;
    }
  }

  if (stylexCssFiles.length === 0) return;
  const misplaced = stylexCssFiles.filter((fileName) => !INITIAL_CSS_NAME_RE.test(fileName));
  if (misplaced.length > 0) {
    throw new Error(`StyleX CSS was injected into a non-entry stylesheet: ${misplaced.join(', ')}`);
  }
}

export function stylexEntryGuardPlugin(): Plugin {
  return {
    name: 'lody-mobile-stylex-entry-guard',
    apply: 'build',
    enforce: 'post',
    generateBundle: {
      order: 'post',
      handler(_options, bundle) {
        assertInitialStylexStylesheet(bundle as Record<string, BundleAssetLike>);
      },
    },
  };
}
